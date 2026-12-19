import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { test } from 'node:test';
import { hashRateLimitIdentifier } from '../src/auth/rateLimiter';

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDatabaseUrl = process.env.TEST_MIGRATIONS_DATABASE_URL;
const enabled =
  process.env.RUN_POSTGRES_SECURITY_TESTS === '1' &&
  databaseUrl !== undefined &&
  migrationsDatabaseUrl !== undefined;

test('PostgreSQL rate limiter enforces atomic shared counters and least-privilege access', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const poolA = new Pool({ connectionString: databaseUrl, max: 10 });
  const poolB = new Pool({ connectionString: databaseUrl, max: 10 });
  const policyKey = 'test.' + randomUUID().replace(/-/g, '');
  const bucketHash = hashRateLimitIdentifier(
    randomBytes(32),
    policyKey,
    '203.0.113.17',
  );

  try {
    await owner.connect();
    assert.equal(
      (await owner.query<{ current_user: string }>('SELECT current_user')).rows[0]?.current_user,
      'app_owner',
    );
    await owner.query(
      'INSERT INTO app_rate_limit.policies ' +
        '(policy_key, window_seconds, max_requests, retention_seconds) ' +
        'VALUES ($1, 60, 5, 120)',
      [policyKey],
    );

    const results = await Promise.all([
      ...Array.from({ length: 10 }, () =>
        poolA.query<{
          allowed: boolean;
          remaining: number;
          retry_after_seconds: number;
        }>(
          'SELECT allowed, remaining, retry_after_seconds ' +
            'FROM app_rate_limit.consume($1, $2)',
          [policyKey, bucketHash],
        ),
      ),
      ...Array.from({ length: 10 }, () =>
        poolB.query<{
          allowed: boolean;
          remaining: number;
          retry_after_seconds: number;
        }>(
          'SELECT allowed, remaining, retry_after_seconds ' +
            'FROM app_rate_limit.consume($1, $2)',
          [policyKey, bucketHash],
        ),
      ),
    ]);

    const decisions = results.map((result) => result.rows[0]);
    assert.equal(decisions.filter((row) => row?.allowed === true).length, 5);
    assert.equal(decisions.filter((row) => row?.allowed === false).length, 15);
    assert.ok(decisions.every((row) =>
      row !== undefined &&
      Number.isInteger(row.remaining) &&
      row.remaining >= 0 &&
      Number.isInteger(row.retry_after_seconds) &&
      row.retry_after_seconds >= 1,
    ));

    const stored = await owner.query<{
      request_count: number;
      bucket_hash: Buffer;
    }>(
      'SELECT request_count, bucket_hash FROM app_rate_limit.counters ' +
        'WHERE bucket_hash = $1',
      [bucketHash],
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0]?.request_count, 6);
    assert.deepEqual(stored.rows[0]?.bucket_hash, bucketHash);

    await assert.rejects(
      poolA.query('SELECT * FROM app_rate_limit.policies'),
      /permission denied/,
    );
    await assert.rejects(
      poolA.query('SELECT * FROM app_rate_limit.counters'),
      /permission denied/,
    );
    await assert.rejects(
      poolA.query('SELECT app_rate_limit.cleanup_expired(10)'),
      /permission denied/,
    );
    await assert.rejects(
      poolA.query(
        'SELECT * FROM app_rate_limit.consume($1, $2)',
        [policyKey, randomBytes(31)],
      ),
      /invalid rate-limit request/,
    );
    await assert.rejects(
      poolA.query(
        'SELECT * FROM app_rate_limit.consume($1, $2)',
        ['missing.' + randomUUID().replace(/-/g, ''), randomBytes(32)],
      ),
      /rate-limit policy is not configured/,
    );
  } finally {
    await owner.query(
      'DELETE FROM app_rate_limit.counters WHERE bucket_hash = $1',
      [bucketHash],
    ).catch(() => undefined);
    await owner.query(
      'DELETE FROM app_rate_limit.policies WHERE policy_key = $1',
      [policyKey],
    ).catch(() => undefined);
    await poolA.end();
    await poolB.end();
    await owner.end();
  }
});


test('PostgreSQL rate-limit cleanup is owner-only, bounded, and skips locked counters', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const locker = new Client({ connectionString: migrationsDatabaseUrl });
  const hashes = Array.from({ length: 4 }, () => randomBytes(32));
  let lockTransactionOpen = false;

  try {
    await owner.connect();
    await locker.connect();
    assert.equal(
      (await owner.query<{ current_user: string }>('SELECT current_user')).rows[0]?.current_user,
      'app_owner',
    );
    assert.equal(
      (await locker.query<{ current_user: string }>('SELECT current_user')).rows[0]?.current_user,
      'app_owner',
    );

    for (let index = 0; index < 3; index += 1) {
      await owner.query(
        'INSERT INTO app_rate_limit.counters (bucket_hash, window_start, request_count, expires_at) ' +
          "VALUES ($1, clock_timestamp() - interval '2 hours', 1, " +
          "clock_timestamp() - interval '30 minutes' + ($2 * interval '1 minute'))",
        [hashes[index], index],
      );
    }
    await owner.query(
      'INSERT INTO app_rate_limit.counters (bucket_hash, window_start, request_count, expires_at) ' +
        "VALUES ($1, clock_timestamp() - interval '2 hours', 1, clock_timestamp() + interval '1 hour')",
      [hashes[3]],
    );

    await locker.query('BEGIN');
    lockTransactionOpen = true;
    const locked = await locker.query(
      'SELECT bucket_hash FROM app_rate_limit.counters WHERE bucket_hash = $1 FOR UPDATE',
      [hashes[0]],
    );
    assert.equal(locked.rowCount, 1);

    await assert.rejects(
      owner.query('SELECT app_rate_limit.cleanup_expired($1)', [null]),
      /invalid cleanup batch size/,
    );
    await assert.rejects(
      owner.query('SELECT app_rate_limit.cleanup_expired($1)', [10001]),
      /invalid cleanup batch size/,
    );
    assert.equal(
      (await owner.query<{ deleted: number }>(
        'SELECT app_rate_limit.cleanup_expired(2) AS deleted',
      )).rows[0]?.deleted,
      2,
    );

    const remaining = await owner.query<{ bucket_hash: Buffer }>(
      'SELECT bucket_hash FROM app_rate_limit.counters WHERE bucket_hash = ANY($1::bytea[])',
      [hashes],
    );
    assert.deepEqual(
      remaining.rows.map((row) => row.bucket_hash.toString('hex')).sort(),
      [hashes[0], hashes[3]].map((hash) => hash.toString('hex')).sort(),
    );

    await locker.query('COMMIT');
    lockTransactionOpen = false;
    assert.equal(
      (await owner.query<{ deleted: number }>(
        'SELECT app_rate_limit.cleanup_expired(2) AS deleted',
      )).rows[0]?.deleted,
      1,
    );
    const future = await owner.query<{ bucket_hash: Buffer }>(
      'SELECT bucket_hash FROM app_rate_limit.counters WHERE bucket_hash = $1',
      [hashes[3]],
    );
    assert.equal(future.rowCount, 1);
  } finally {
    if (lockTransactionOpen) {
      await locker.query('ROLLBACK').catch(() => undefined);
    }
    await owner.query(
      'DELETE FROM app_rate_limit.counters WHERE bucket_hash = ANY($1::bytea[])',
      [hashes],
    ).catch(() => undefined);
    await locker.end();
    await owner.end();
  }
});


test('dedicated maintenance login can only invoke bounded rate-limit cleanup', {
  skip: process.env.RUN_POSTGRES_SECURITY_TESTS !== '1' ||
    process.env.TEST_MAINTENANCE_DATABASE_URL === undefined,
}, async () => {
  const maintenance = new Client({ connectionString: process.env.TEST_MAINTENANCE_DATABASE_URL });
  try {
    await maintenance.connect();
    assert.equal(
      (await maintenance.query<{ current_user: string }>('SELECT current_user')).rows[0]?.current_user,
      'app_maintenance',
    );
    await assert.rejects(maintenance.query('SELECT * FROM app_rate_limit.counters'), /permission denied/);
    await assert.rejects(maintenance.query('SELECT * FROM app_rate_limit.policies'), /permission denied/);
    await assert.rejects(maintenance.query('SELECT * FROM app.sessions'), /permission denied/);
    await assert.rejects(
      maintenance.query('SELECT app_rate_limit.cleanup_expired($1)', [null]),
      /invalid cleanup batch size/,
    );
    await assert.rejects(
      maintenance.query('SELECT app_rate_limit.cleanup_expired($1)', [10001]),
      /invalid cleanup batch size/,
    );
    const result = await maintenance.query<{ deleted: number }>(
      'SELECT app_rate_limit.cleanup_expired(1) AS deleted',
    );
    assert.ok(Number.isInteger(result.rows[0]?.deleted));
    assert.ok((result.rows[0]?.deleted ?? -1) >= 0);
    assert.ok((result.rows[0]?.deleted ?? 10001) <= 1);
  } finally {
    await maintenance.end();
  }
});
