import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { test } from 'node:test';
import {
  buildRlsContextPayload,
  RLS_CONTEXT_AUDIENCE,
  installRlsContext,
  withRlsContext,
} from '../src/db/rlsContext';

const USER_ID = '123e4567-e89b-42d3-a456-426614174000';
const TELEGRAM_USER_ID = '123456789012345';
const KEY = {
  keyId: 'test-v1',
  secret: Buffer.alloc(32, 7),
};

test('canonical RLS assertion payload has a fixed, delimiter-safe field order', () => {
  const payload = buildRlsContextPayload({
    keyId: 'test-v1',
    audience: RLS_CONTEXT_AUDIENCE,
    telegramUserId: TELEGRAM_USER_ID,
    userId: USER_ID.toUpperCase(),
    backendPid: 4321,
    transactionId: '123456789',
    issuedAt: 1797700000,
    expiresAt: 1797700030,
    nonce: '123e4567-e89b-42d3-a456-426614174001',
  });

  assert.equal(
    payload.toString('utf8'),
    'diarytrader-rls-context|v1|diarytrader:postgres-rls-context:v1|test-v1|123456789012345|123e4567-e89b-42d3-a456-426614174000|4321|123456789|1797700000|1797700030|123e4567-e89b-42d3-a456-426614174001',
  );
});

test('canonical payload rejects malformed identity, key id, PID and transaction id', () => {
  const base = {
    keyId: 'test-v1',
    audience: RLS_CONTEXT_AUDIENCE,
    telegramUserId: TELEGRAM_USER_ID,
    userId: USER_ID,
    backendPid: 4321,
    transactionId: '123456789',
    issuedAt: 1797700000,
    expiresAt: 1797700030,
    nonce: '123e4567-e89b-42d3-a456-426614174001',
  };

  assert.throws(() => buildRlsContextPayload({ ...base, keyId: 'bad|key' }), /key id/);
  assert.throws(() => buildRlsContextPayload({ ...base, audience: 'other-purpose' }), /audience/);
  assert.throws(() => buildRlsContextPayload({ ...base, telegramUserId: '000123' }), /Telegram user ID/);
  assert.throws(() => buildRlsContextPayload({ ...base, telegramUserId: '9223372036854775808' }), /Telegram user ID/);
  assert.throws(() => buildRlsContextPayload({ ...base, expiresAt: 1797700031 }), /expiry/);
  assert.throws(() => buildRlsContextPayload({ ...base, userId: 'not-a-uuid' }), /UUID/);
  assert.throws(() => buildRlsContextPayload({ ...base, backendPid: 0 }), /PID/);
  assert.throws(() => buildRlsContextPayload({ ...base, transactionId: '01' }), /transaction ID/);
  assert.throws(() => buildRlsContextPayload({ ...base, issuedAt: Number.MAX_SAFE_INTEGER + 1 }), /timestamp/);
});

test('installRlsContext signs the backend PID and current transaction returned by PostgreSQL', async () => {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes('pg_backend_pid()')) {
        return { rows: [{ backend_pid: 4321, transaction_id: '123456789' }] };
      }
      return { rows: [] };
    },
  } as unknown as PoolClient;

  await installRlsContext(client, USER_ID, TELEGRAM_USER_ID, KEY);

  assert.equal(calls.length, 2);
  assert.match(calls[0]?.sql ?? '', /pg_current_xact_id\(\)/);
  assert.match(calls[1]?.sql ?? '', /app_security\.set_user_context/);
  assert.doesNotMatch(calls[1]?.sql ?? '', /set_config|current_setting/i);

  const values = calls[1]?.values;
  assert.ok(values);
  const [keyId, userId, telegramUserId, pid, xid, issuedAt, expiresAt, audience, nonce, signature] = values;
  assert.equal(keyId, KEY.keyId);
  assert.equal(userId, USER_ID);
  assert.equal(telegramUserId, TELEGRAM_USER_ID);
  assert.equal(pid, 4321);
  assert.equal(xid, '123456789');
  assert.equal(typeof issuedAt, 'number');
  assert.equal(typeof expiresAt, 'number');
  assert.equal(audience, RLS_CONTEXT_AUDIENCE);
  assert.equal(typeof nonce, 'string');
  assert.ok(Buffer.isBuffer(signature));

  const expected = createHmac('sha256', KEY.secret)
    .update(buildRlsContextPayload({
      keyId: String(keyId),
      audience: RLS_CONTEXT_AUDIENCE,
      telegramUserId: String(telegramUserId),
      userId: String(userId),
      backendPid: Number(pid),
      transactionId: String(xid),
      issuedAt: Number(issuedAt),
      expiresAt: Number(expiresAt),
      nonce: String(nonce),
    }))
    .digest();

  assert.deepEqual(signature, expected);
});

test('installRlsContext rejects a non-32-byte signing key before database access', async () => {
  let queried = false;
  const client = {
    query: async () => {
      queried = true;
      return { rows: [] };
    },
  } as unknown as PoolClient;

  await assert.rejects(
    () => installRlsContext(client, USER_ID, TELEGRAM_USER_ID, { keyId: 'test-v1', secret: Buffer.alloc(31) }),
    /exactly 32 bytes/,
  );
  assert.equal(queried, false);
});

test('withRlsContext uses one client and commits only after the callback succeeds', async () => {
  const calls: string[] = [];
  let releaseCount = 0;
  let releasedWithError: boolean | undefined;
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('pg_backend_pid()')) {
        return { rows: [{ backend_pid: 4321, transaction_id: '123456789' }] };
      }
      return { rows: [] };
    },
    release: (error?: boolean) => {
      releaseCount += 1;
      releasedWithError = error;
    },
  };
  const pool = {
    connect: async () => client,
  } as unknown as Pool;

  const result = await withRlsContext(pool, USER_ID, TELEGRAM_USER_ID, KEY, async (connection) => {
    assert.equal(connection, client);
    calls.push('WORK');
    return 'ok';
  });

  assert.equal(result, 'ok');
  assert.equal(calls[0], 'BEGIN');
  assert.equal(calls.at(-2), 'WORK');
  assert.equal(calls.at(-1), 'COMMIT');
  assert.equal(releaseCount, 1);
  assert.equal(releasedWithError, undefined);
});

test('withRlsContext rolls back callback failures before releasing the client', async () => {
  const calls: string[] = [];
  let releasedWithError: boolean | undefined;
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('pg_backend_pid()')) {
        return { rows: [{ backend_pid: 4321, transaction_id: '123456789' }] };
      }
      return { rows: [] };
    },
    release: (error?: boolean) => {
      releasedWithError = error;
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;

  await assert.rejects(
    () => withRlsContext(pool, USER_ID, TELEGRAM_USER_ID, KEY, async () => {
      throw new Error('work failed');
    }),
    /work failed/,
  );

  assert.equal(calls.at(-1), 'ROLLBACK');
  assert.equal(releasedWithError, undefined);
});

test('withRlsContext destroys a connection when COMMIT outcome is uncertain', async () => {
  const calls: string[] = [];
  let releasedWithError: boolean | undefined;
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('pg_backend_pid()')) {
        return { rows: [{ backend_pid: 4321, transaction_id: '123456789' }] };
      }
      if (sql === 'COMMIT') throw new Error('connection lost');
      return { rows: [] };
    },
    release: (error?: boolean) => {
      releasedWithError = error;
    },
  };
  const pool = { connect: async () => client } as unknown as Pool;

  await assert.rejects(
    () => withRlsContext(pool, USER_ID, TELEGRAM_USER_ID, KEY, async () => 'ok'),
    /connection lost/,
  );

  assert.equal(calls.at(-1), 'COMMIT');
  assert.equal(calls.includes('ROLLBACK'), false);
  assert.equal(releasedWithError, true);
});
