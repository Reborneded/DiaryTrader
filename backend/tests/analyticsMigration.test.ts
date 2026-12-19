import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const migrations = join(process.cwd(), 'migrations');

test('migration 0017 stores only allowlisted first-party product events under forced RLS', async () => {
  const up = await readFile(join(migrations, '0017_product_analytics_events.up.sql'), 'utf8');
  const down = await readFile(join(migrations, '0017_product_analytics_events.down.sql'), 'utf8');

  assert.match(up, /CREATE TABLE app\.product_events/);
  assert.match(up, /event_id uuid PRIMARY KEY/);
  assert.match(up, /event_type IN \('session_started', 'app_opened', 'section_viewed'\)/);
  assert.match(up, /section_key text[\s\S]*journal[\s\S]*settings/);
  assert.match(up, /occurred_at timestamptz NOT NULL DEFAULT clock_timestamp\(\)/);
  assert.match(up, /actor_user_id uuid NOT NULL REFERENCES app_private\.users/);
  assert.match(up, /FOREIGN KEY \(session_id, actor_user_id\)[\s\S]*REFERENCES app\.sessions/);
  assert.match(up, /ENABLE ROW LEVEL SECURITY/);
  assert.match(up, /FORCE ROW LEVEL SECURITY/);
  assert.match(up, /CREATE POLICY product_events_user_insert[\s\S]*TO app_api/);
  assert.match(up, /actor_user_id = app_security\.current_user_id\(\)/);
  assert.match(up, /GRANT INSERT \(event_id, event_type, section_key, actor_user_id, session_id\)[\s\S]*TO app_api/);
  assert.match(up, /REVOKE ALL ON app\.product_events FROM PUBLIC, app_api/);
  assert.doesNotMatch(up, /GRANT SELECT[^;]*product_events[^;]*TO app_api/);
  assert.match(up, /interval '90 days'/);
  assert.match(up, /FOR UPDATE SKIP LOCKED/);
  assert.match(up, /GRANT EXECUTE ON FUNCTION app\.cleanup_expired_product_events\(integer\) TO app_maintenance/);
  assert.match(up, /analytics\.event\.ip/);
  assert.match(up, /analytics\.event\.session/);
  assert.match(down, /DROP TABLE app\.product_events/);
  assert.match(down, /DROP FUNCTION app\.cleanup_expired_product_events/);
});

test('analytics event schema rejects client timestamps and arbitrary properties', async () => {
  const up = await readFile(join(migrations, '0017_product_analytics_events.up.sql'), 'utf8');
  assert.doesNotMatch(up, /client_timestamp|payload jsonb|properties jsonb/i);
  assert.match(up, /schema_version smallint NOT NULL DEFAULT 1 CHECK \(schema_version = 1\)/);
});
