import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { test } from 'node:test';
import { withRlsContext, type RlsContextSigningKey } from '../src/db/rlsContext';
import {
  generateRefreshBindingValue,
  generateRefreshToken,
  hashRefreshBinding,
  hashRefreshToken,
} from '../src/auth/tokens';

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDatabaseUrl = process.env.TEST_MIGRATIONS_DATABASE_URL;
const enabled =
  process.env.RUN_POSTGRES_SECURITY_TESTS === '1' &&
  databaseUrl !== undefined &&
  migrationsDatabaseUrl !== undefined;

function telegramId(): string {
  return (randomBytes(8).readBigUInt64BE() % 9_000_000_000_000_000_000n + 1n).toString();
}

test('PostgreSQL auth session storage and identity lookups enforce owner RLS and narrow grants', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const key: RlsContextSigningKey = {
    keyId: 'session_test_' + randomUUID().replace(/-/g, ''),
    secret: randomBytes(32),
  };
  const userA = randomUUID();
  const userB = randomUUID();
  const telegramA = telegramId();
  const telegramB = telegramId();
  const fingerprint = randomBytes(32).toString('hex');
  const idempotencyHash = randomBytes(32);
  const recoveryHash = randomBytes(32);
  const refreshToken = generateRefreshToken();
  const refreshHash = hashRefreshToken(refreshToken);
  const bindingA = generateRefreshBindingValue();
  const bindingHashA = hashRefreshBinding(bindingA);
  let keyInserted = false;
  let usersInserted = false;
  let sessionA: string | undefined;
  let sessionB: string | undefined;
  let refreshA: string | undefined;

  try {
    await owner.connect();
    assert.equal((await owner.query<{ current_user: string }>('SELECT current_user')).rows[0]?.current_user, 'app_owner');
    await owner.query(
      'INSERT INTO app_private.rls_context_keys (key_id, secret) VALUES ($1, $2)',
      [key.keyId, key.secret],
    );
    keyInserted = true;
    await owner.query(
      'INSERT INTO app_private.users (id, telegram_user_id) VALUES ($1::uuid, $2::bigint), ($3::uuid, $4::bigint)',
      [userA, telegramA, userB, telegramB],
    );
    usersInserted = true;

    const createSession = async (
      userId: string,
      telegramUserId: string,
      bindingValue: string,
    ): Promise<string> =>
      withRlsContext(pool, userId, telegramUserId, key, async (client) => {
        const now = Date.now();
        const absoluteExpiry = new Date(now + 90 * 24 * 60 * 60 * 1000);
        const idleExpiry = new Date(now + 30 * 24 * 60 * 60 * 1000);
        const result = await client.query<{ id: string }>(
          'INSERT INTO app.sessions (user_id, idle_expires_at, absolute_expires_at, refresh_binding_hash, binding_expires_at, csrf_nonce) ' +
          'VALUES ($1::uuid, $2, $3, $4, $3, $5) RETURNING id::text',
          [userId, idleExpiry, absoluteExpiry, hashRefreshBinding(bindingValue), randomBytes(32)],
        );
        const id = result.rows[0]?.id;
        assert.ok(id);
        return id;
      });

    sessionA = await createSession(userA, telegramA, bindingA);
    sessionB = await createSession(userB, telegramB, generateRefreshBindingValue());

    await withRlsContext(pool, userA, telegramA, key, async (client) => {
      const session = await client.query<{ id: string }>(
        'SELECT id::text FROM app.sessions WHERE id = $1::uuid FOR UPDATE',
        [sessionA],
      );
      assert.equal(session.rowCount, 1);

      const token = await client.query<{ id: string }>(
        "INSERT INTO app.refresh_tokens (session_id, token_hash, expires_at) " +
        "SELECT id, $2, LEAST(clock_timestamp() + interval '30 days', absolute_expires_at) " +
        'FROM app.sessions WHERE id = $1::uuid RETURNING id::text',
        [sessionA, refreshHash],
      );
      refreshA = token.rows[0]?.id;
      assert.ok(refreshA);

      const lockedToken = await client.query<{ id: string }>(
        'SELECT id::text FROM app.refresh_tokens WHERE id = $1::uuid FOR UPDATE',
        [refreshA],
      );
      assert.equal(lockedToken.rowCount, 1);

      const visibleSessions = await client.query<{ id: string }>(
        'SELECT id::text FROM app.sessions ORDER BY id',
      );
      assert.deepEqual(visibleSessions.rows.map((row) => row.id), [sessionA]);

      const hiddenUpdate = await client.query(
        'UPDATE app.sessions SET last_used_at = clock_timestamp() WHERE id = $1::uuid',
        [sessionB],
      );
      assert.equal(hiddenUpdate.rowCount, 0);

      await client.query(
        "INSERT INTO app.auth_audit_events (event_type, actor_user_id, session_id, outcome_code, correlation_id) " +
        "VALUES ('session_created', $1::uuid, $2::uuid, 'success', $3::uuid)",
        [userA, sessionA, randomUUID()],
      );

      await client.query(
        "SELECT set_config('app.bootstrap_initdata_fingerprint', $1, true)",
        [fingerprint],
      );
      await client.query(
        "INSERT INTO app.auth_initdata_replays " +
        "(fingerprint, idempotency_key_hash, recovery_secret_hash, status, expires_at) " +
        "VALUES ($1, $2, $3, 'pending', clock_timestamp() + interval '5 minutes')",
        [fingerprint, idempotencyHash, recoveryHash],
      );
      const bound = await client.query(
        "UPDATE app.auth_initdata_replays SET status = 'issued', user_id = $2::uuid, " +
        'session_id = $3::uuid, initial_refresh_token_id = $4::uuid, ' +
        "escrow_ciphertext = $5, escrow_nonce = $6, escrow_key_id = 'escrow-test' " +
        'WHERE fingerprint = $1',
        [fingerprint, userA, sessionA, refreshA, randomBytes(48), randomBytes(12)],
      );
      assert.equal(bound.rowCount, 1);

      const recoveryIdentity = await client.query<{
        session_id: string;
        user_id: string;
        telegram_user_id: string;
      }>(
        'SELECT session_id::text, user_id::text, telegram_user_id::text ' +
        'FROM app_security.lookup_login_recovery_session($1, $2, $3)',
        [fingerprint, idempotencyHash, recoveryHash],
      );
      assert.equal(recoveryIdentity.rowCount, 1);
      assert.equal(recoveryIdentity.rows[0]?.session_id, sessionA);
      assert.equal(recoveryIdentity.rows[0]?.user_id, userA);
      assert.equal(recoveryIdentity.rows[0]?.telegram_user_id, telegramA);

      const replayLock = await client.query(
        'SELECT fingerprint FROM app.auth_initdata_replays WHERE fingerprint = $1 FOR UPDATE',
        [fingerprint],
      );
      assert.equal(replayLock.rowCount, 1);

      const consumed = await client.query(
        "UPDATE app.auth_initdata_replays SET status = 'consumed', escrow_ciphertext = NULL, " +
        "escrow_nonce = NULL, escrow_key_id = NULL WHERE fingerprint = $1",
        [fingerprint],
      );
      assert.equal(consumed.rowCount, 1);

      const noLongerRecoverable = await client.query(
        'SELECT session_id FROM app_security.lookup_login_recovery_session($1, $2, $3)',
        [fingerprint, idempotencyHash, recoveryHash],
      );
      assert.equal(noLongerRecoverable.rowCount, 0);
    });

    const refreshIdentity = await pool.query<{
      session_id: string;
      user_id: string;
      telegram_user_id: string;
    }>(
      'SELECT session_id::text, user_id::text, telegram_user_id::text ' +
      'FROM app_security.lookup_refresh_session($1, $2)',
      [refreshHash, bindingHashA],
    );
    assert.equal(refreshIdentity.rowCount, 1);
    assert.equal(refreshIdentity.rows[0]?.session_id, sessionA);
    assert.equal(refreshIdentity.rows[0]?.user_id, userA);
    assert.equal(refreshIdentity.rows[0]?.telegram_user_id, telegramA);

    const mismatchedBinding = await pool.query(
      'SELECT session_id FROM app_security.lookup_refresh_session($1, $2)',
      [refreshHash, randomBytes(32)],
    );
    assert.equal(mismatchedBinding.rowCount, 0);

    const accessIdentity = await pool.query<{ telegram_user_id: string | null }>(
      'SELECT app_security.resolve_access_telegram_id($1::uuid, $2::uuid)::text AS telegram_user_id',
      [userA, sessionA],
    );
    assert.equal(accessIdentity.rows[0]?.telegram_user_id, telegramA);
    const wrongAccessPair = await pool.query<{ telegram_user_id: string | null }>(
      'SELECT app_security.resolve_access_telegram_id($1::uuid, $2::uuid)::text AS telegram_user_id',
      [userA, sessionB],
    );
    assert.equal(wrongAccessPair.rows[0]?.telegram_user_id, null);

    await assert.rejects(
      pool.query(
        'INSERT INTO app.sessions (user_id, idle_expires_at, absolute_expires_at, refresh_binding_hash, binding_expires_at, csrf_nonce) ' +
        "VALUES ($1::uuid, clock_timestamp() + interval '1 day', clock_timestamp() + interval '2 days', $2, " +
        "clock_timestamp() + interval '2 days', $3)",
        [userB, randomBytes(32), randomBytes(32)],
      ),
      /row-level security policy/,
    );
    await assert.rejects(
      pool.query('SELECT event_id FROM app.auth_audit_events'),
      /permission denied/,
    );
    await assert.rejects(
      pool.query('UPDATE app.auth_initdata_replays SET fingerprint = $2 WHERE fingerprint = $1',
        [fingerprint, randomBytes(32).toString('hex')]),
      /permission denied/,
    );
    await assert.rejects(
      pool.query('DELETE FROM app.auth_initdata_replays WHERE fingerprint = $1', [fingerprint]),
      /permission denied/,
    );
    await assert.rejects(
      pool.query('SELECT * FROM app_private.users'),
      /permission denied/,
    );
    await assert.rejects(
      pool.query('DELETE FROM app.sessions WHERE id = $1::uuid', [sessionA]),
      /permission denied/,
    );

    await withRlsContext(pool, userB, telegramB, key, async (client) => {
      const sessions = await client.query<{ id: string }>(
        'SELECT id::text FROM app.sessions ORDER BY id',
      );
      assert.deepEqual(sessions.rows.map((row) => row.id), [sessionB]);
      const replays = await client.query('SELECT fingerprint FROM app.auth_initdata_replays');
      assert.equal(replays.rowCount, 0);
    });
  } catch (error) {
    const failure = error as { name?: string; message?: string; code?: string; detail?: string; constraint?: string };
    process.stderr.write('Auth session integration failure: ' + JSON.stringify({
      name: failure.name, message: failure.message, code: failure.code,
      detail: failure.detail, constraint: failure.constraint,
    }) + '\n');
    throw error;
  } finally {
    if (usersInserted) {
      await owner.query('DELETE FROM app.auth_audit_events WHERE actor_user_id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.query(
        'DELETE FROM app.auth_initdata_replays WHERE fingerprint = $1 OR user_id = ANY($2::uuid[])',
        [fingerprint, [userA, userB]],
      );
      await owner.query(
        'DELETE FROM app.refresh_tokens WHERE session_id IN (SELECT id FROM app.sessions WHERE user_id = ANY($1::uuid[]))',
        [[userA, userB]],
      );
      await owner.query('DELETE FROM app.sessions WHERE user_id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.query('DELETE FROM app_private.users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
    }
    if (keyInserted) {
      await owner.query('DELETE FROM app_private.rls_context_keys WHERE key_id = $1', [key.keyId]);
    }
    await pool.end();
    await owner.end();
  }
});
