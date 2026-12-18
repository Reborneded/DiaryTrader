import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const migrations = join(process.cwd(), 'migrations');

test('migration 0010 creates owner-scoped auth state with forced RLS', async () => {
  const up = await readFile(join(migrations, '0010_auth_session_storage.up.sql'), 'utf8');

  for (const table of [
    'sessions',
    'refresh_tokens',
    'auth_initdata_replays',
    'auth_audit_events',
  ]) {
    assert.match(up, new RegExp('CREATE TABLE app\\.' + table + '\\b'));
    assert.match(up, new RegExp('ALTER TABLE app\\.' + table + ' ENABLE ROW LEVEL SECURITY'));
    assert.match(up, new RegExp('ALTER TABLE app\\.' + table + ' FORCE ROW LEVEL SECURITY'));
  }

  assert.match(up, /sessions_owner_select[\s\S]*user_id = app_security\.current_user_id\(\)/);
  assert.match(up, /refresh_tokens_owner_select[\s\S]*s\.user_id = app_security\.current_user_id\(\)/);
  assert.match(up, /auth_initdata_replays_pending_insert[\s\S]*status = 'pending'/);
  assert.match(up, /auth_initdata_replays_initial_bind[\s\S]*status = 'issued'/);
  assert.match(up, /auth_initdata_replays_owner_consume[\s\S]*status IN \('consumed', 'revoked'\)/);
  assert.match(up, /auth_audit_events_owner_insert[\s\S]*actor_user_id = app_security\.current_user_id\(\)/);
  assert.match(up, /FOREIGN KEY \(successor_id, session_id\)/);
  assert.match(up, /FOREIGN KEY \(initial_refresh_token_id, session_id\)/);
  assert.match(up, /GRANT UPDATE \([\s\S]*\) ON app\.sessions TO app_api/);
  assert.match(up, /GRANT UPDATE \([\s\S]*\) ON app\.refresh_tokens TO app_api/);
  assert.match(up, /REVOKE DELETE ON app\.sessions, app\.refresh_tokens, app\.auth_initdata_replays,[\s\S]*FROM app_api/);
});

test('migration 0010 does not grant audit reads or replay fingerprint mutation', async () => {
  const up = await readFile(join(migrations, '0010_auth_session_storage.up.sql'), 'utf8');

  assert.match(up, /GRANT INSERT \([\s\S]*\) ON app\.auth_audit_events TO app_api/);
  assert.doesNotMatch(up, /GRANT SELECT[^;]*ON app\.auth_audit_events TO app_api/);
  assert.match(up, /GRANT UPDATE \([\s\S]*status, user_id, session_id, initial_refresh_token_id/);
  assert.doesNotMatch(up, /GRANT UPDATE \([^)]*fingerprint/);
});

test('migration 0010 down refuses to discard existing authentication records', async () => {
  const down = await readFile(join(migrations, '0010_auth_session_storage.down.sql'), 'utf8');

  assert.match(down, /IF EXISTS \(SELECT 1 FROM app\.auth_audit_events\)/);
  assert.match(down, /OR EXISTS \(SELECT 1 FROM app\.auth_initdata_replays\)/);
  assert.match(down, /OR EXISTS \(SELECT 1 FROM app\.refresh_tokens\)/);
  assert.match(down, /OR EXISTS \(SELECT 1 FROM app\.sessions\)/);
  assert.match(down, /Cannot roll back auth session storage while authentication records exist/);
});
