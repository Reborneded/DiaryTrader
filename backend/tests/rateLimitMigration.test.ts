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

test('migration 0014 provisions conservative endpoint-specific auth policies', async () => {
  const up = await readFile(join(migrations, '0014_auth_rate_limit_policies.up.sql'), 'utf8');
  for (const key of ['auth.csrf.ip','auth.login.ip','auth.login.identity','auth.refresh.ip','auth.refresh.credential','auth.logout.ip','auth.logout.session','auth.jwks.ip']) {
    assert.ok(up.includes("'" + key + "'"), 'missing policy ' + key);
  }
  assert.match(up, /auth\.login\.identity'\s*,\s*900\s*,\s*5\s*,\s*86400/);
  assert.match(up, /auth\.refresh\.credential'\s*,\s*300\s*,\s*10\s*,\s*86400/);
});

test('migration 0014 down removes only the seeded auth policy keys', async () => {
  const down = await readFile(join(migrations, '0014_auth_rate_limit_policies.down.sql'), 'utf8');
  assert.match(down, /DELETE FROM app_rate_limit\.policies/);
  assert.match(down, /auth\.csrf\.ip/);
  assert.match(down, /auth\.jwks\.ip/);
  assert.doesNotMatch(down, /DELETE FROM app_rate_limit\.counters/);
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


test('migration 0015 rejects NULL cleanup batches and preserves bounded SKIP LOCKED deletion', async () => {
  const up = await readFile(join(migrations, '0015_harden_rate_limit_cleanup.up.sql'), 'utf8');
  const down = await readFile(join(migrations, '0015_harden_rate_limit_cleanup.down.sql'), 'utf8');
  assert.match(up, /p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000/);
  assert.match(up, /LIMIT p_batch_size[\s\S]*FOR UPDATE SKIP LOCKED/);
  assert.match(up, /SECURITY INVOKER/);
  assert.match(up, /REVOKE ALL ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) FROM PUBLIC/);
  assert.match(up, /REVOKE ALL ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) FROM app_api/);
  assert.match(up, /GRANT EXECUTE ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) TO app_owner/);
  assert.match(down, /IF p_batch_size < 1 OR p_batch_size > 10000/);
});


test('migration 0016 isolates bounded cleanup behind the dedicated maintenance login', async () => {
  const up = await readFile(join(migrations, '0016_dedicated_rate_limit_maintenance.up.sql'), 'utf8');
  const down = await readFile(join(migrations, '0016_dedicated_rate_limit_maintenance.down.sql'), 'utf8');
  assert.match(up, /SECURITY DEFINER/);
  assert.match(up, /SET search_path = pg_catalog, app_rate_limit, pg_temp/);
  assert.match(up, /p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000/);
  assert.match(up, /FOR UPDATE SKIP LOCKED/);
  assert.match(up, /REVOKE ALL ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) FROM PUBLIC/);
  assert.match(up, /REVOKE ALL ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) FROM app_api/);
  assert.match(up, /GRANT EXECUTE ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) TO app_maintenance/);
  assert.doesNotMatch(up, /GRANT (SELECT|INSERT|UPDATE|DELETE).*app_rate_limit\.(policies|counters).*TO app_maintenance/);
  assert.match(down, /SECURITY INVOKER/);
  assert.match(down, /REVOKE ALL ON FUNCTION app_rate_limit\.cleanup_expired\(integer\) FROM app_maintenance/);
});
