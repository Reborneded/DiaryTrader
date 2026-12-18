import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const upSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0006_rls_transaction_context.up.sql'),
  'utf8',
);
const downSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0006_rls_transaction_context.down.sql'),
  'utf8',
);

function normalizeSql(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

test('migration 0006 creates isolated private and callable security schemas', () => {
  const normalized = normalizeSql(upSql);

  assert.match(normalized, /create schema app_private authorization app_owner/);
  assert.match(normalized, /create schema app_security authorization app_owner/);
  assert.match(normalized, /create extension pgcrypto with schema app_private/);
  assert.match(normalized, /revoke all on schema app_private from public, app_api/);
  assert.match(normalized, /grant usage on schema app_security to app_api/);
  assert.match(normalized, /create table app_private\.rls_context_keys/);
  assert.match(normalized, /secret bytea not null check \(octet_length\(secret\) = 32\)/);
  assert.match(normalized, /create table app_private\.rls_contexts/);
  assert.match(normalized, /primary key \(backend_pid, transaction_id\)/);
});

test('migration 0006 binds the signed assertion to PID and transaction and fails closed', () => {
  const normalized = normalizeSql(upSql);

  assert.match(normalized, /security definer set search_path = pg_catalog, app_private, pg_temp/);
  assert.match(normalized, /p_backend_pid <> pg_backend_pid\(\)/);
  assert.match(normalized, /p_transaction_id <> pg_current_xact_id\(\)/);
  assert.match(normalized, /app_private\.hmac\(v_payload, v_key, 'sha256'\)/);
  assert.match(normalized, /app_private\.secure_bytea_equal\(v_expected, p_signature\)/);
  assert.match(normalized, /invalid rls context assertion/);
  assert.match(normalized, /on conflict \(backend_pid, transaction_id\) do nothing/);
  assert.match(normalized, /rls context already installed for this transaction/);
  assert.doesNotMatch(normalized, /current_setting\s*\(|set_config\s*\(/);
});

test('migration 0006 cleans context at transaction end and exposes only narrow functions', () => {
  const normalized = normalizeSql(upSql);

  assert.match(normalized, /create constraint trigger rls_context_cleanup/);
  assert.match(normalized, /deferrable initially deferred/);
  assert.match(normalized, /execute function app_private\.cleanup_rls_context\(\)/);
  assert.match(normalized, /create function app_security\.current_user_id\(\)/);
  assert.match(normalized, /where context\.backend_pid = pg_backend_pid\(\)/);
  assert.match(normalized, /and context\.transaction_id = pg_current_xact_id\(\)/);
  assert.match(normalized, /revoke all on function app_security\.set_user_context/);
  assert.match(normalized, /revoke all on function app_security\.current_user_id/);
  assert.match(normalized, /grant execute on function app_security\.set_user_context/);
  assert.match(normalized, /grant execute on function app_security\.current_user_id/);
  assert.match(normalized, /alter default privileges for role app_owner revoke execute on functions from public/);
});

test('migration 0006 down explicitly restores the legacy PUBLIC function default', () => {
  const normalized = normalizeSql(downSql);

  assert.match(normalized, /drop extension pgcrypto/);
  assert.match(normalized, /drop schema app_security/);
  assert.match(normalized, /drop schema app_private cascade/);
  assert.match(downSql, /security-regressive/i);
  assert.match(normalized, /alter default privileges for role app_owner grant execute on functions to public/);
});
