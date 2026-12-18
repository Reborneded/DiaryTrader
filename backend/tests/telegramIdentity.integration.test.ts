import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { test } from 'node:test';
import { withTelegramRlsContext } from '../src/auth/telegramIdentity';
import type { VerifiedInitData } from '../src/auth/telegramInitData';
import type { RlsContextSigningKey } from '../src/db/rlsContext';

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDatabaseUrl = process.env.TEST_MIGRATIONS_DATABASE_URL;
const enabled =
  process.env.RUN_POSTGRES_SECURITY_TESTS === '1' &&
  databaseUrl !== undefined &&
  migrationsDatabaseUrl !== undefined;

test('PostgreSQL resolves only signed Telegram identities and installs matching RLS context', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const key: RlsContextSigningKey = {
    keyId: `telegram_test_${randomUUID().replace(/-/g, '')}`,
    secret: randomBytes(32),
  };
  const telegramUserId = (
    randomBytes(8).readBigUInt64BE() % 9_000_000_000_000_000_000n + 1n
  ).toString();
  const verified: VerifiedInitData = {
    authDate: Math.floor(Date.now() / 1000),
    user: { id: telegramUserId },
  };
  let keyInserted = false;

  try {
    await owner.connect();
    const role = await owner.query<{ current_user: string }>('SELECT current_user');
    assert.equal(role.rows[0]?.current_user, 'app_owner');
    await owner.query(
      'INSERT INTO app_private.rls_context_keys (key_id, secret) VALUES ($1, $2)',
      [key.keyId, key.secret],
    );
    keyInserted = true;

    const security = await owner.query<{
      owner: string; security_definer: boolean; config: string[] | null;
      api_execute: boolean; public_execute: boolean;
      api_private_usage: boolean; api_user_select: boolean;
    }>(
      "SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer, p.proconfig AS config, has_function_privilege('app_api', p.oid, 'EXECUTE') AS api_execute, has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute, has_schema_privilege('app_api', 'app_private', 'USAGE') AS api_private_usage, has_table_privilege('app_api', 'app_private.users', 'SELECT') AS api_user_select FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app_security' AND p.proname = 'resolve_telegram_user'"
    );
    assert.equal(security.rows[0]?.owner, 'app_owner');
    assert.equal(security.rows[0]?.security_definer, true);
    assert.ok(security.rows[0]?.config?.some((value) => value.includes('search_path=pg_catalog, app_private, pg_temp')));
    assert.equal(security.rows[0]?.api_execute, true);
    assert.equal(security.rows[0]?.public_execute, false);
    assert.equal(security.rows[0]?.api_private_usage, false);
    assert.equal(security.rows[0]?.api_user_select, false);

    const first = await withTelegramRlsContext(pool, verified, key, async (client, userId) => {
      const current = await client.query<{ user_id: string | null }>(
        'SELECT app_security.current_user_id()::text AS user_id',
      );
      assert.equal(current.rows[0]?.user_id, userId);
      return userId;
    });
    assert.match(first, /^[0-9a-f-]{36}$/i);

    const stored = await owner.query<{ id: string; status: string }>(
      'SELECT id::text, status FROM app_private.users WHERE telegram_user_id = $1::bigint',
      [telegramUserId],
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0]?.id, first);
    assert.equal(stored.rows[0]?.status, 'active');

    const second = await withTelegramRlsContext(pool, verified, key, async (_client, userId) => userId);
    assert.equal(second, first);
    const stillOne = await owner.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM app_private.users WHERE telegram_user_id = $1::bigint',
      [telegramUserId],
    );
    assert.equal(stillOne.rows[0]?.count, '1');

    await assert.rejects(
      pool.query('SELECT * FROM app_private.users'),
      /permission denied/,
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const identity = await client.query<{ backend_pid: number; transaction_id: string }>(
        'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
      );
      const row = identity.rows[0];
      assert.ok(row);
      const now = Math.floor(Date.now() / 1000);
      await assert.rejects(
        client.query(
          'SELECT app_security.resolve_telegram_user($1::text, $2::bigint, $3::integer, $4::xid8, $5::bigint, $6::bigint, $7::text, $8::uuid, $9::bytea)',
          [
            key.keyId,
            telegramUserId,
            row.backend_pid,
            row.transaction_id,
            now,
            now + 30,
            'diarytrader:telegram-bootstrap:v1',
            randomUUID(),
            randomBytes(32),
          ],
        ),
        /Invalid Telegram identity assertion/,
      );
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }

    await owner.query(
      "UPDATE app_private.users SET status = 'blocked' WHERE telegram_user_id = $1::bigint",
      [telegramUserId],
    );
    await assert.rejects(
      withTelegramRlsContext(pool, verified, key, async () => 'must-not-run'),
      /Telegram account is unavailable/,
    );
  } finally {
    if (keyInserted) {
      await owner.query(
        'DELETE FROM app_private.users WHERE telegram_user_id = $1::bigint',
        [telegramUserId],
      );
      await owner.query('DELETE FROM app_private.rls_context_keys WHERE key_id = $1', [key.keyId]);
    }
    await pool.end();
    await owner.end();
  }
});
