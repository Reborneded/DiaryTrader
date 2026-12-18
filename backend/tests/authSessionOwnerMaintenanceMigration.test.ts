import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const migrations = join(process.cwd(), 'migrations');

test('migration 0011 grants maintenance RLS only to app_owner', async () => {
  const up = await readFile(join(migrations, '0011_auth_session_owner_maintenance.up.sql'), 'utf8');
  const down = await readFile(join(migrations, '0011_auth_session_owner_maintenance.down.sql'), 'utf8');
  const tables = ['sessions', 'refresh_tokens', 'auth_initdata_replays', 'auth_audit_events'];

  for (const table of tables) {
    assert.match(up, new RegExp('CREATE POLICY ' + table + '_owner_maintenance ON app\\.' + table));
    assert.match(up, new RegExp('FOR ALL TO app_owner'));
  }
  assert.doesNotMatch(up, /TO app_api/);
  assert.match(down, /DROP POLICY auth_audit_events_owner_maintenance/);
  assert.match(down, /DROP POLICY auth_initdata_replays_owner_maintenance/);
  assert.match(down, /DROP POLICY refresh_tokens_owner_maintenance/);
  assert.match(down, /DROP POLICY sessions_owner_maintenance/);
});

test('migration 0010 down temporarily grants owner visibility before its data-loss guard', async () => {
  const down = await readFile(join(migrations, '0010_auth_session_storage.down.sql'), 'utf8');
  const firstPolicy = down.indexOf('CREATE POLICY sessions_owner_maintenance');
  const guard = down.indexOf('DO $guard$');
  assert.ok(firstPolicy >= 0 && guard > firstPolicy);
  assert.match(down, /IF EXISTS \(SELECT 1 FROM app\.auth_audit_events\)/);
  assert.match(down, /OR EXISTS \(SELECT 1 FROM app\.auth_initdata_replays\)/);
});
