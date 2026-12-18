import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const upSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0007_rls_context_audience_expiry.up.sql'),
  'utf8',
);
const downSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0007_rls_context_audience_expiry.down.sql'),
  'utf8',
);

function normalizeSql(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

test('migration 0007 replaces the setter with explicit purpose and expiry claims', () => {
  const normalized = normalizeSql(upSql);

  assert.match(normalized, /p_expires_at bigint/);
  assert.match(normalized, /p_audience text/);
  assert.match(normalized, /p_request_id uuid/);
  assert.match(normalized, /p_audience <> 'diarytrader:postgres-rls-context:v1'/);
  assert.match(normalized, /p_expires_at - p_issued_at > 30/);
  assert.match(normalized, /p_transaction_id <> pg_current_xact_id\(\)/);
  assert.match(normalized, /app_private\.hmac\(v_payload, v_key, 'sha256'\)/);
  assert.match(normalized, /app_private\.secure_bytea_equal\(v_expected, p_signature\)/);
  assert.match(normalized, /revoke all on function app_security\.set_user_context/);
  assert.match(normalized, /grant execute on function app_security\.set_user_context/);
  assert.match(normalized, /drop function app_security\.set_user_context\(\s*text, uuid, integer, xid8, bigint, uuid, bytea\s*\)/);
});

test('migration 0007 down restores the old setter while preserving private execution grants', () => {
  const normalized = normalizeSql(downSql);

  assert.match(normalized, /p_nonce uuid/);
  assert.match(normalized, /p_issued_at > v_now \+ 5 or p_issued_at < v_now - 30/);
  assert.match(normalized, /revoke all on function app_security\.set_user_context/);
  assert.match(normalized, /grant execute on function app_security\.set_user_context/);
  assert.match(normalized, /drop function app_security\.set_user_context\(\s*text, uuid, integer, xid8, bigint, bigint, text, uuid, bytea\s*\)/);
});
