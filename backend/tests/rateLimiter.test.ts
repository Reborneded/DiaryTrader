import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { test } from 'node:test';
import {
  consumeRateLimit,
  enforceRateLimit,
  hashRateLimitIdentifier,
  RateLimitExceededError,
} from '../src/auth/rateLimiter';

test('rate-limit identifiers are keyed, policy-scoped and stable', () => {
  const key = randomBytes(32);
  const first = hashRateLimitIdentifier(key, 'auth.login.ip', '203.0.113.8');

  assert.equal(first.length, 32);
  assert.deepEqual(first, hashRateLimitIdentifier(key, 'auth.login.ip', '203.0.113.8'));
  assert.notDeepEqual(first, hashRateLimitIdentifier(key, 'auth.refresh.ip', '203.0.113.8'));
  assert.notDeepEqual(first, hashRateLimitIdentifier(randomBytes(32), 'auth.login.ip', '203.0.113.8'));
  assert.notDeepEqual(first, hashRateLimitIdentifier(key, 'auth.login.ip', '203.0.113.9'));
});

test('rate-limit identifier rejects malformed key, policy and empty/oversized identity', () => {
  assert.throws(() => hashRateLimitIdentifier(randomBytes(31), 'auth.login.ip', '127.0.0.1'));
  assert.throws(() => hashRateLimitIdentifier(randomBytes(32), 'Auth.Login', '127.0.0.1'));
  assert.throws(() => hashRateLimitIdentifier(randomBytes(32), 'auth.login.ip', ''));
  assert.throws(() => hashRateLimitIdentifier(randomBytes(32), 'auth.login.ip', 'x'.repeat(1025)));
});

test('consumeRateLimit calls only the narrow atomic PostgreSQL function', async () => {
  let statement = '';
  let values: readonly unknown[] | undefined;
  const pool = {
    query: async (sql: string, params: readonly unknown[]) => {
      statement = sql;
      values = params;
      return {
        rowCount: 1,
        rows: [{ allowed: true, remaining: 4, retry_after_seconds: 12 }],
      };
    },
  } as unknown as Pool;

  const hash = randomBytes(32);
  const decision = await consumeRateLimit(pool, 'auth.login.ip', hash);

  assert.match(statement, /app_rate_limit\.consume\(\$1, \$2\)/);
  assert.deepEqual(values, ['auth.login.ip', hash]);
  assert.deepEqual(decision, { allowed: true, remaining: 4, retryAfterSeconds: 12 });
});

test('consumeRateLimit rejects malformed inputs and unexpected database results', async () => {
  const pool = {
    query: async () => ({ rowCount: 0, rows: [] }),
  } as unknown as Pool;

  await assert.rejects(consumeRateLimit(pool, 'auth.login.ip', randomBytes(31)), /32 bytes/);
  await assert.rejects(consumeRateLimit(pool, 'Auth.Login', randomBytes(32)), /policy key/);
  await assert.rejects(consumeRateLimit(pool, 'auth.login.ip', randomBytes(32)), /invalid rate-limit decision/);
});

test('enforceRateLimit throws a 429 error with a bounded retry delay', () => {
  assert.doesNotThrow(() => enforceRateLimit({
    allowed: true,
    remaining: 0,
    retryAfterSeconds: 3,
  }));

  assert.throws(
    () => enforceRateLimit({ allowed: false, remaining: 0, retryAfterSeconds: 9 }),
    (error: unknown) => {
      assert.ok(error instanceof RateLimitExceededError);
      assert.equal(error.statusCode, 429);
      assert.equal(error.retryAfterSeconds, 9);
      return true;
    },
  );
});
