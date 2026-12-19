import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const migrations = join(process.cwd(), 'migrations');

test('migration 0013 isolates shared rate-limit state and exposes only atomic consumption', async () => {
  const up = await readFile(join(migrations, '0013_shared_rate_limiter.up.sql'), 'utf8');

  assert.match(up, /CREATE SCHEMA app_rate_limit AUTHORIZATION app_owner/);
  assert.match(up, /CREATE TABLE app_rate_limit\.policies/);
  assert.match(up, /CREATE TABLE app_rate_limit\.counters/);
  assert.match(up, /PRIMARY KEY \(bucket_hash, window_start\)/);
  assert.match(up, /octet_length\(bucket_hash\) = 32/);
  assert.match(up, /REVOKE ALL ON app_rate_limit\.policies, app_rate_limit\.counters FROM app_api/);
  assert.match(up, /SECURITY DEFINER[\s\S]*SET search_path = pg_catalog, app_rate_limit, pg_temp/);
  assert.match(up, /GRANT EXECUTE ON FUNCTION app_rate_limit\.consume\(text, bytea\) TO app_api/);
  assert.doesNotMatch(up, /GRANT (SELECT|INSERT|UPDATE|DELETE).*app_rate_limit\.(policies|counters).*TO app_api/);
  assert.match(up, /LEAST\([\s\S]*current_counter\.request_count \+ 1[\s\S]*v_policy\.max_requests \+ 1/);
  assert.match(up, /cleanup_expired/);
  assert.match(up, /FOR UPDATE SKIP LOCKED/);
});

test('migration 0013 down removes only the rate-limit objects', async () => {
  const down = await readFile(join(migrations, '0013_shared_rate_limiter.down.sql'), 'utf8');

  assert.match(down, /DROP FUNCTION app_rate_limit\.cleanup_expired/);
  assert.match(down, /DROP FUNCTION app_rate_limit\.consume/);
  assert.match(down, /DROP TABLE app_rate_limit\.counters/);
  assert.match(down, /DROP TABLE app_rate_limit\.policies/);
  assert.match(down, /DROP SCHEMA app_rate_limit/);
  assert.doesNotMatch(down, /DROP SCHEMA app\b|DROP TABLE app\./);
});
