import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const upSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0005_revoke_broad_app_api_defaults.up.sql'),
  'utf8',
);
const downSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0005_revoke_broad_app_api_defaults.down.sql'),
  'utf8',
);

function normalizeSql(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

test('migration 0005 revokes only the broad app_api table default privileges', () => {
  const normalized = normalizeSql(upSql);

  assert.match(
    normalized,
    /alter default privileges for role app_owner in schema app revoke select, insert, update, delete on tables from app_api;/,
  );
  assert.match(
    normalized,
    /alter default privileges for role app_owner in schema app revoke usage, select on sequences from app_api;/,
  );
  assert.equal((normalized.match(/alter default privileges/g) ?? []).length, 2);
  assert.equal(/\bgrant\b/.test(normalized), false);
  assert.equal(/\bcreate\b|\bdrop\b|\btruncate\b/.test(normalized), false);
});

test('migration 0005 rollback explicitly documents and restores the legacy grants', () => {
  const normalized = normalizeSql(downSql);

  assert.match(
    normalized,
    /alter default privileges for role app_owner in schema app grant select, insert, update, delete on tables to app_api;/,
  );
  assert.match(
    normalized,
    /alter default privileges for role app_owner in schema app grant usage, select on sequences to app_api;/,
  );
  assert.match(downSql, /security-regressive rollback/i);
  assert.equal((normalized.match(/alter default privileges/g) ?? []).length, 2);
});
