import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const migrations = join(process.cwd(), 'migrations');

test('migration 0012 exposes only narrow identity lookup functions to app_api', async () => {
  const up = await readFile(join(migrations, '0012_auth_identity_lookup_functions.up.sql'), 'utf8');

  for (const name of [
    'resolve_access_telegram_id',
    'lookup_refresh_session',
    'lookup_login_recovery_session',
  ]) {
    assert.match(up, new RegExp('CREATE FUNCTION app_security\\.' + name));
    assert.match(up, new RegExp('ALTER FUNCTION app_security\\.' + name));
    assert.match(up, new RegExp('REVOKE ALL ON FUNCTION app_security\\.' + name + '[\\s\\S]*FROM PUBLIC'));
    assert.match(up, new RegExp('GRANT EXECUTE ON FUNCTION app_security\\.' + name + '[\\s\\S]*TO app_api'));
  }

  assert.equal((up.match(/CREATE FUNCTION[\s\S]*?SECURITY DEFINER/g) ?? []).length, 3);
  assert.equal((up.match(/SET search_path = pg_catalog, app, app_private, pg_temp/g) ?? []).length, 3);
  assert.match(up, /secure_bytea_equal\(s\.refresh_binding_hash, p_binding_hash\)/);
  assert.match(up, /secure_bytea_equal\(r\.idempotency_key_hash, p_idempotency_key_hash\)/);
  assert.match(up, /secure_bytea_equal\(r\.recovery_secret_hash, p_recovery_secret_hash\)/);
  assert.match(up, /t\.rotated_at IS NULL/);
  assert.match(up, /s\.binding_expires_at > statement_timestamp\(\)/);
});

test('migration 0012 down removes only the three narrow identity lookup functions', async () => {
  const down = await readFile(join(migrations, '0012_auth_identity_lookup_functions.down.sql'), 'utf8');
  assert.match(down, /DROP FUNCTION app_security\.lookup_login_recovery_session/);
  assert.match(down, /DROP FUNCTION app_security\.lookup_refresh_session/);
  assert.match(down, /DROP FUNCTION app_security\.resolve_access_telegram_id/);
});
