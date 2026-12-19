import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const migrations = join(process.cwd(), 'migrations');

test('migration 0018 creates a forced-RLS per-user trade journal with least-privilege grants', async () => {
  const up = await readFile(join(migrations, '0018_trade_journal.up.sql'), 'utf8');
  const down = await readFile(join(migrations, '0018_trade_journal.down.sql'), 'utf8');

  assert.match(up, /CREATE TABLE app\.trades/);
  assert.match(up, /user_id uuid NOT NULL REFERENCES app_private\.users\(id\) ON DELETE CASCADE/);
  assert.match(up, /legacy_id text/);
  assert.match(up, /CREATE UNIQUE INDEX trades_user_legacy_id_unique/);
  assert.match(up, /ENABLE ROW LEVEL SECURITY/);
  assert.match(up, /FORCE ROW LEVEL SECURITY/);
  assert.match(up, /CREATE POLICY trades_user_access ON app\.trades[\s\S]*TO app_api/);
  assert.match(up, /user_id = app_security\.current_user_id\(\)/);
  assert.match(up, /CREATE POLICY trades_owner_maintenance ON app\.trades[\s\S]*TO app_owner/);
  assert.match(up, /REVOKE ALL ON app\.trades FROM PUBLIC, app_api/);
  assert.match(up, /GRANT SELECT ON app\.trades TO app_api/);
  assert.match(up, /GRANT INSERT \([\s\S]*user_id[\s\S]*\) ON app\.trades TO app_api/);
  assert.match(up, /GRANT UPDATE \([\s\S]*entry_screenshot_key[\s\S]*\) ON app\.trades TO app_api/);
  assert.match(up, /GRANT DELETE ON app\.trades TO app_api/);
  assert.match(up, /trades\.api\.ip/);
  assert.match(up, /trades\.api\.session/);
  assert.match(down, /DROP TABLE app\.trades/);
  assert.match(down, /DELETE FROM app_rate_limit\.policies/);
});

test('trade screenshot object keys are constrained to the owning user namespace', async () => {
  const up = await readFile(join(migrations, '0018_trade_journal.up.sql'), 'utf8');
  assert.ok(up.includes("entry_screenshot_key LIKE user_id::text || '/%'"));
  assert.ok(up.includes("result_screenshot_key LIKE user_id::text || '/%'"));
  assert.doesNotMatch(up, /GRANT UPDATE \([^)]*user_id/);
});

test('MinIO policy is bucket-scoped and does not grant public or administrative access', async () => {
  const policyPath = join(process.cwd(), '..', 'deploy', 'minio', 'trades-policy.json');
  const policy = JSON.parse(await readFile(policyPath, 'utf8')) as {
    Statement: Array<{ Action: string[]; Resource: string[]; Effect: string }>;
  };
  assert.equal(policy.Statement.length, 2);
  assert.deepEqual(policy.Statement[0]?.Resource, ['arn:aws:s3:::diarytrader-private']);
  assert.deepEqual(policy.Statement[1]?.Resource, ['arn:aws:s3:::diarytrader-private/*']);
  assert.equal(policy.Statement.every((statement) => statement.Effect === 'Allow'), true);
  assert.equal(policy.Statement.some((statement) => statement.Action.includes('s3:*')), false);
});

test('production Compose isolates MinIO root credentials from the backend API', async () => {
  const compose = await readFile(join(process.cwd(), '..', 'docker-compose.production.yml'), 'utf8');
  const backendStart = compose.indexOf('  backend:\n');
  const backendEnd = compose.indexOf('\n  migrate:', backendStart);
  const minioStart = compose.indexOf('  minio:\n');
  const minioEnd = compose.indexOf('\n  # Creates the private bucket', minioStart);
  const backend = compose.slice(backendStart, backendEnd);
  const minio = compose.slice(minioStart, minioEnd);
  assert.match(backend, /\.env\.minio-app/);
  assert.doesNotMatch(backend, /\.env\.minio-root|MINIO_ROOT_USER|MINIO_ROOT_PASSWORD/);
  assert.match(minio, /\.env\.minio-root/);
  assert.equal(minio.includes('\n    ports:'), false);
});
