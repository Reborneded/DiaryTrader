import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { test } from 'node:test';
import {
  RLS_CONTEXT_AUDIENCE,
  installRlsContext,
  withRlsContext,
  type RlsContextSigningKey,
} from '../src/db/rlsContext';

// Integration tests require explicit non-production test database URLs.
const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDatabaseUrl = process.env.TEST_MIGRATIONS_DATABASE_URL;
const enabled =
  process.env.RUN_POSTGRES_SECURITY_TESTS === '1' &&
  databaseUrl !== undefined &&
  migrationsDatabaseUrl !== undefined;

const SET_CONTEXT_SQL =
  'SELECT app_security.set_user_context($1::text, $2::uuid, $3::bigint, $4::integer, $5::xid8, $6::bigint, $7::bigint, $8::text, $9::uuid, $10::bytea)';

interface AssertionInput {
  keyId: string;
  audience: string;
  telegramUserId: string;
  userId: string;
  backendPid: number;
  transactionId: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  signature: Buffer;
}

function signAssertion(
  input: Omit<AssertionInput, 'signature'>,
  secret: Buffer,
): Buffer {
  const payload = [
    'diarytrader-rls-context',
    'v1',
    input.audience,
    input.keyId,
    input.telegramUserId,
    input.userId.toLowerCase(),
    String(input.backendPid),
    input.transactionId,
    String(input.issuedAt),
    String(input.expiresAt),
    input.nonce.toLowerCase(),
  ].join('|');
  return createHmac('sha256', secret).update(payload, 'utf8').digest();
}

async function assertTelegramIdentityIsBound(pool: Pool, key: RlsContextSigningKey): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ backend_pid: number; transaction_id: string }>(
      'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
    );
    const row = result.rows[0];
    assert.ok(row);
    const input = {
      keyId: key.keyId,
      audience: RLS_CONTEXT_AUDIENCE,
      telegramUserId: '123456789012345',
      userId: randomUUID(),
      backendPid: row.backend_pid,
      transactionId: row.transaction_id,
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 30,
      nonce: randomUUID(),
    };
    const signature = signAssertion(input, key.secret);
    await assert.rejects(
      client.query(SET_CONTEXT_SQL, [input.keyId, input.userId, '987654321098765', input.backendPid, input.transactionId, input.issuedAt, input.expiresAt, input.audience, input.nonce, signature]),
      /Invalid RLS context assertion/,
    );
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}

async function assertRejectedAssertion(
  pool: Pool,
  key: RlsContextSigningKey,
  mutate: (input: Omit<AssertionInput, 'signature'>) => Omit<AssertionInput, 'signature'>,
  signingSecret = key.secret,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{
      backend_pid: number;
      transaction_id: string;
    }>(
      'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
    );
    const row = result.rows[0];
    assert.ok(row);
    const original = {
      keyId: key.keyId,
      audience: RLS_CONTEXT_AUDIENCE,
      telegramUserId: '123456789012345',
      userId: randomUUID(),
      backendPid: row.backend_pid,
      transactionId: row.transaction_id,
      issuedAt: Math.floor(Date.now() / 1000),
      expiresAt: Math.floor(Date.now() / 1000) + 30,
      nonce: randomUUID(),
    };
    const changed = mutate(original);
    const signature = signAssertion(changed, signingSecret);

    await assert.rejects(
      client.query(SET_CONTEXT_SQL, [
        changed.keyId,
        changed.userId,
        changed.telegramUserId,
        changed.backendPid,
        changed.transactionId,
        changed.issuedAt,
        changed.expiresAt,
        changed.audience,
        changed.nonce,
        signature,
      ]),
      /Invalid RLS context assertion/,
    );
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }
}

test('PostgreSQL RLS context resists spoofing, replay and connection reuse', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const key: RlsContextSigningKey = {
    keyId: `test_${randomUUID().replace(/-/g, '')}`,
    secret: randomBytes(32),
  };
  let keyInserted = false;
  let probeTable: string | undefined;

  try {
    await owner.connect();
    const ownerRole = await owner.query<{ current_user: string }>(
      'SELECT current_user',
    );
    assert.equal(ownerRole.rows[0]?.current_user, 'app_owner');

    await owner.query(
      'INSERT INTO app_private.rls_context_keys (key_id, secret) VALUES ($1, $2)',
      [key.keyId, key.secret],
    );
    keyInserted = true;

    // Verify that the private row stores the exact Telegram ID that was signed.
    await owner.query('BEGIN');
    try {
      const ownerIdentity = await owner.query<{ backend_pid: number; transaction_id: string }>(
        'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
      );
      const ownerRow = ownerIdentity.rows[0];
      assert.ok(ownerRow);
      const ownerAssertion = {
        keyId: key.keyId,
        audience: RLS_CONTEXT_AUDIENCE,
        telegramUserId: '123456789012345',
        userId: randomUUID(),
        backendPid: ownerRow.backend_pid,
        transactionId: ownerRow.transaction_id,
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 30,
        nonce: randomUUID(),
      };
      const ownerSignature = signAssertion(ownerAssertion, key.secret);
      await owner.query(SET_CONTEXT_SQL, [ownerAssertion.keyId, ownerAssertion.userId, ownerAssertion.telegramUserId, ownerAssertion.backendPid, ownerAssertion.transactionId, ownerAssertion.issuedAt, ownerAssertion.expiresAt, ownerAssertion.audience, ownerAssertion.nonce, ownerSignature]);
      const storedIdentity = await owner.query<{ user_id: string; telegram_user_id: string }>(
        'SELECT user_id::text, telegram_user_id::text FROM app_private.rls_contexts WHERE backend_pid = $1 AND transaction_id = $2::xid8',
        [ownerAssertion.backendPid, ownerAssertion.transactionId],
      );
      assert.equal(storedIdentity.rows[0]?.user_id, ownerAssertion.userId);
      assert.equal(storedIdentity.rows[0]?.telegram_user_id, ownerAssertion.telegramUserId);
      await owner.query('COMMIT');
      const ownerCleanup = await owner.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM app_private.rls_contexts WHERE backend_pid = $1 AND transaction_id = $2::xid8',
        [ownerAssertion.backendPid, ownerAssertion.transactionId],
      );
      assert.equal(ownerCleanup.rows[0]?.count, '0');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }

    const apiRole = await pool.query<{ current_user: string }>('SELECT current_user');
    assert.equal(apiRole.rows[0]?.current_user, 'app_api');
    const userA = randomUUID();
    const userB = randomUUID();
    const telegramA = '123456789012345';
    const telegramB = '987654321098765';
    probeTable = 'rls_probe_' + randomUUID().replace(/-/g, '');
    const probeTableSql = 'app.' + probeTable;
    await owner.query('BEGIN');
    try {
      await owner.query('CREATE TABLE ' + probeTableSql + ' (user_id uuid NOT NULL, payload text NOT NULL)');
      await owner.query('INSERT INTO ' + probeTableSql + ' (user_id, payload) VALUES ($1, $2), ($3, $4)', [userA, 'A-secret', userB, 'B-secret']);
      await owner.query('ALTER TABLE ' + probeTableSql + ' ENABLE ROW LEVEL SECURITY');
      await owner.query('ALTER TABLE ' + probeTableSql + ' FORCE ROW LEVEL SECURITY');
      await owner.query('CREATE POLICY tenant_isolation ON ' + probeTableSql + ' USING (user_id = app_security.current_user_id()) WITH CHECK (user_id = app_security.current_user_id())');
      await owner.query('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ' + probeTableSql + ' TO app_api');
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }

    const noTenantRows = await pool.query('SELECT user_id, payload FROM ' + probeTableSql);
    assert.equal(noTenantRows.rowCount, 0);
    await assert.rejects(
      pool.query('INSERT INTO ' + probeTableSql + ' (user_id, payload) VALUES ($1, $2)', [userA, 'no-context-write']),
      /row-level security policy/
    );

    const visibleToA = await withRlsContext(pool, userA, telegramA, key, async (client) => {
      const rows = await client.query('SELECT user_id::text, payload FROM ' + probeTableSql + ' ORDER BY payload');
      const updated = await client.query('UPDATE ' + probeTableSql + ' SET payload = $1 WHERE user_id = $2', ['tampered-B', userB]);
      const deleted = await client.query('DELETE FROM ' + probeTableSql + ' WHERE user_id = $1', [userB]);
      await client.query('INSERT INTO ' + probeTableSql + ' (user_id, payload) VALUES ($1, $2)', [userA, 'A-added']);
      return { rows: rows.rows, updated: updated.rowCount, deleted: deleted.rowCount };
    });
    assert.deepEqual(visibleToA.rows.map((row) => row.payload), ['A-secret']);
    assert.equal(visibleToA.updated, 0);
    assert.equal(visibleToA.deleted, 0);

    const visibleToB = await withRlsContext(pool, userB, telegramB, key, async (client) => {
      const rows = await client.query('SELECT user_id::text, payload FROM ' + probeTableSql + ' ORDER BY payload');
      return rows.rows;
    });
    assert.deepEqual(visibleToB.map((row) => row.payload), ['B-secret']);
    await assert.rejects(
      withRlsContext(pool, userA, telegramA, key, async (client) => {
        await client.query('INSERT INTO ' + probeTableSql + ' (user_id, payload) VALUES ($1, $2)', [userB, 'cross-tenant-write']);
      }),
      /row-level security policy/
    );


    // No context is a closed state.
    const empty = await pool.query<{ user_id: string | null }>(
      'SELECT app_security.current_user_id()::text AS user_id',
    );
    assert.equal(empty.rows[0]?.user_id, null);

    // A signed assertion sets the internal UUID; caller-controlled GUC changes
    // cannot change the identity returned by the SECURITY DEFINER getter.
    const first = await withRlsContext(pool, userA, telegramA, key, async (client) => {
      const before = await client.query<{ user_id: string | null }>(
        'SELECT app_security.current_user_id()::text AS user_id',
      );
      await client.query("SELECT set_config('app.user_id', $1, true)", [userB]);
      const after = await client.query<{ user_id: string | null }>(
        'SELECT app_security.current_user_id()::text AS user_id',
      );
      const identity = await client.query<{
        backend_pid: number;
        transaction_id: string;
      }>(
        'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
      );
      return {
        before: before.rows[0]?.user_id,
        after: after.rows[0]?.user_id,
        backendPid: identity.rows[0]?.backend_pid,
        transactionId: identity.rows[0]?.transaction_id,
      };
    });

    assert.equal(first.before, userA);
    assert.equal(first.after, userA);
    assert.ok(first.backendPid);
    assert.ok(first.transactionId);

    // Deferred cleanup removes the private context before COMMIT completes.
    const cleaned = await owner.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM app_private.rls_contexts WHERE backend_pid = $1 AND transaction_id = $2::xid8',
      [first.backendPid, first.transactionId],
    );
    assert.equal(cleaned.rows[0]?.count, '0');

    // Pool max=1 forces reuse of the same PostgreSQL backend. Its next
    // transaction must have no inherited identity.
    const reused = await pool.query<{
      backend_pid: number;
      user_id: string | null;
    }>(
      'SELECT pg_backend_pid() AS backend_pid, app_security.current_user_id()::text AS user_id',
    );
    assert.equal(reused.rows[0]?.backend_pid, first.backendPid);
    assert.equal(reused.rows[0]?.user_id, null);

    // A second identity cannot be installed in one transaction.
    await assert.rejects(
      withRlsContext(pool, userA, telegramA, key, async (client) => {
        await installRlsContext(client, userB, telegramB, key);
      }),
      /already installed/,
    );

    // A failed request rolls back its context and leaves no state behind.
    await assert.rejects(
      withRlsContext(pool, userA, telegramA, key, async () => {
        throw new Error('intentional rollback probe');
      }),
      /intentional rollback probe/,
    );
    const noLeakedRows = await owner.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM app_private.rls_contexts',
    );
    assert.equal(noLeakedRows.rows[0]?.count, '0');

    // Invalid MAC, expired assertion, wrong backend PID, wrong transaction ID
    // and a tampered signature all fail closed.
    await assertRejectedAssertion(pool, key, (input) => input, randomBytes(32));
    await assertRejectedAssertion(pool, key, (input) => ({ ...input, keyId: 'unknown-test-key' }));
    await assertRejectedAssertion(pool, key, (input) => ({ ...input, audience: 'diarytrader:other-purpose:v1' }));
    await assertRejectedAssertion(pool, key, (input) => ({
      ...input,
      issuedAt: Math.floor(Date.now() / 1000) - 60,
      expiresAt: Math.floor(Date.now() / 1000) - 30,
    }));
    await assertRejectedAssertion(pool, key, (input) => ({
      ...input,
      expiresAt: input.issuedAt + 31,
    }));
    await assertTelegramIdentityIsBound(pool, key);
    await assertRejectedAssertion(pool, key, (input) => ({
      ...input,
      backendPid: input.backendPid + 1,
    }));
    await assertRejectedAssertion(pool, key, (input) => ({
      ...input,
      transactionId: (BigInt(input.transactionId) + 1n).toString(),
    }));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<{
        backend_pid: number;
        transaction_id: string;
      }>(
        'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
      );
      const row = current.rows[0];
      assert.ok(row);
      const input = {
        keyId: key.keyId,
        audience: RLS_CONTEXT_AUDIENCE,
        telegramUserId: telegramA,
        userId: randomUUID(),
        backendPid: row.backend_pid,
        transactionId: row.transaction_id,
        issuedAt: Math.floor(Date.now() / 1000),
        expiresAt: Math.floor(Date.now() / 1000) + 30,
        nonce: randomUUID(),
      };
      const signature = signAssertion(input, key.secret);
      signature[0] = (signature[0] ?? 0) ^ 0xff;
      await assert.rejects(
        client.query(SET_CONTEXT_SQL, [
          input.keyId,
          input.userId,
          input.telegramUserId,
          input.backendPid,
          input.transactionId,
          input.issuedAt,
          input.expiresAt,
          input.audience,
          input.nonce,
          signature,
        ]),
        /Invalid RLS context assertion/,
      );
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }

    // app_api can call only the narrow public functions; it cannot inspect
    // private keys/context or assume the migration role.
    await assert.rejects(
      pool.query('SELECT secret FROM app_private.rls_context_keys'),
      /permission denied/,
    );
    await assert.rejects(pool.query('SET ROLE app_owner'), /permission denied/);
    await assert.rejects(pool.query('SELECT * FROM app_private.rls_contexts'), /permission denied/);
    await assert.rejects(pool.query('SELECT * FROM app_meta.schema_migrations'), /permission denied/);
    await assert.rejects(pool.query('CREATE TABLE app.rls_api_must_not_create (id integer)'), /permission denied/);

    const grants = await owner.query<{
      private_usage: boolean;
      security_usage: boolean;
      setter_definer: boolean;
      getter_definer: boolean;
      setter_owner: string;
      getter_owner: string;
      setter_config: string[] | null;
      getter_config: string[] | null;
      public_execute: boolean;
    }>(`
      SELECT
        has_schema_privilege('app_api', 'app_private', 'USAGE') AS private_usage,
        has_schema_privilege('app_api', 'app_security', 'USAGE') AS security_usage,
        setter.prosecdef AS setter_definer,
        getter.prosecdef AS getter_definer,
        pg_get_userbyid(setter.proowner) AS setter_owner,
        pg_get_userbyid(getter.proowner) AS getter_owner,
        setter.proconfig AS setter_config,
        getter.proconfig AS getter_config,
        COALESCE((SELECT bool_or(acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') FROM aclexplode(COALESCE(setter.proacl, acldefault('f', setter.proowner))) AS acl), false) AS public_execute
      FROM pg_proc setter
      JOIN pg_namespace setter_ns ON setter_ns.oid = setter.pronamespace
      JOIN pg_proc getter ON getter.proname = 'current_user_id'
      JOIN pg_namespace getter_ns ON getter_ns.oid = getter.pronamespace
      WHERE setter_ns.nspname = 'app_security'
        AND setter.proname = 'set_user_context'
        AND getter_ns.nspname = 'app_security'
    `);
    assert.equal(grants.rows[0]?.private_usage, false);
    assert.equal(grants.rows[0]?.security_usage, true);
    assert.equal(grants.rows[0]?.setter_definer, true);
    assert.equal(grants.rows[0]?.getter_definer, true);
    assert.equal(grants.rows[0]?.public_execute, false);
    assert.equal(grants.rows[0]?.setter_owner, 'app_owner');
    assert.equal(grants.rows[0]?.getter_owner, 'app_owner');
    assert.ok(grants.rows[0]?.setter_config?.some((value) => value.includes('search_path=pg_catalog, app_private, pg_temp')));
    assert.ok(grants.rows[0]?.getter_config?.some((value) => value.includes('search_path=pg_catalog, app_private, pg_temp')));

    const roleSecurity = await owner.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcreatedb: boolean; rolcreaterole: boolean; app_owner_member: boolean; owned_relations: string }>(
      "SELECT role.rolsuper, role.rolbypassrls, role.rolcreatedb, role.rolcreaterole, pg_has_role('app_api', 'app_owner', 'MEMBER') AS app_owner_member, (SELECT count(*)::text FROM pg_class relation WHERE relation.relowner = role.oid AND relation.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')) AS owned_relations FROM pg_roles role WHERE role.rolname = 'app_api'"
    );
    assert.equal(roleSecurity.rows[0]?.rolsuper, false);
    assert.equal(roleSecurity.rows[0]?.rolbypassrls, false);
    assert.equal(roleSecurity.rows[0]?.rolcreatedb, false);
    assert.equal(roleSecurity.rows[0]?.rolcreaterole, false);
    assert.equal(roleSecurity.rows[0]?.app_owner_member, false);
    assert.equal(roleSecurity.rows[0]?.owned_relations, '0');

    const forcedRls = await owner.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      'SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass($1)',
      [probeTableSql],
    );
    assert.equal(forcedRls.rows[0]?.relrowsecurity, true);
    assert.equal(forcedRls.rows[0]?.relforcerowsecurity, true);
  } finally {
    await pool.end();
    if (probeTable !== undefined) {
      await owner.query('DROP TABLE IF EXISTS app.' + probeTable);
    }
    if (keyInserted) {
      await owner.query('DELETE FROM app_private.rls_context_keys WHERE key_id = $1', [key.keyId]);
    }
    await owner.end();
  }
});
