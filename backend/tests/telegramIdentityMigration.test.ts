import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const upSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0009_trusted_telegram_user_bootstrap.up.sql'),
  'utf8',
);
const downSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0009_trusted_telegram_user_bootstrap.down.sql'),
  'utf8',
);

function normalizeSql(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

test('migration 0009 keeps the Telegram user directory private', () => {
  const normalized = normalizeSql(upSql);
  assert.match(normalized, /create table app_private\.users/);
  assert.match(normalized, /telegram_user_id bigint not null unique check \(telegram_user_id > 0\)/);
  assert.match(normalized, /status in \('active', 'blocked', 'deleted'\)/);
  assert.match(normalized, /revoke all on table app_private\.users from public, app_api/);
});

test('migration 0009 requires a transaction-bound signed bootstrap assertion', () => {
  const normalized = normalizeSql(upSql);
  assert.match(normalized, /create function app_security\.resolve_telegram_user/);
  assert.match(normalized, /security definer/);
  assert.match(normalized, /set search_path = pg_catalog, app_private, pg_temp/);
  assert.match(normalized, /p_backend_pid <> pg_backend_pid\(\)/);
  assert.match(normalized, /p_transaction_id <> pg_current_xact_id\(\)/);
  assert.match(normalized, /diarytrader:telegram-bootstrap:v1/);
  assert.match(normalized, /app_private\.secure_bytea_equal/);
  assert.match(normalized, /on conflict \(telegram_user_id\) do update/);
  assert.match(normalized, /where app_private\.users\.status = 'active'/);
  assert.match(normalized, /revoke all on function app_security\.resolve_telegram_user/);
  assert.match(normalized, /grant execute on function app_security\.resolve_telegram_user/);
});

test('migration 0009 down removes only the private user bootstrap objects', () => {
  const normalized = normalizeSql(downSql);
  assert.match(normalized, /drop function app_security\.resolve_telegram_user/);
  assert.match(normalized, /cannot roll back trusted telegram user bootstrap while users exist/);
  assert.match(normalized, /drop table app_private\.users/);
  assert.doesNotMatch(normalized, /drop schema|cascade/);
});
