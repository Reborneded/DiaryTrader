import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const upSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0008_rls_context_telegram_identity.up.sql'),
  'utf8',
);
const downSql = readFileSync(
  path.resolve(process.cwd(), 'migrations/0008_rls_context_telegram_identity.down.sql'),
  'utf8',
);

function normalizeSql(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

test('migration 0008 binds Telegram numeric identity and internal UUID in one assertion', () => {
  const normalized = normalizeSql(upSql);

  assert.match(normalized, /add column telegram_user_id bigint not null check \(telegram_user_id > 0\)/);
  assert.match(normalized, /p_telegram_user_id bigint/);
  assert.match(normalized, /p_telegram_user_id <= 0/);
  assert.match(normalized, /p_telegram_user_id::text/);
  assert.match(normalized, /telegram_user_id\s*\) values/);
  assert.match(normalized, /text, uuid, bigint, integer, xid8, bigint, bigint, text, uuid, bytea/);
  assert.match(normalized, /revoke all on function app_security\.set_user_context/);
  assert.match(normalized, /grant execute on function app_security\.set_user_context/);
});

test('migration 0008 down restores the 0007 setter and removes only the private Telegram field', () => {
  const normalized = normalizeSql(downSql);

  assert.match(normalized, /drop column telegram_user_id/);
  assert.match(normalized, /p_audience <> 'diarytrader:postgres-rls-context:v1'/);
  assert.match(normalized, /p_expires_at - p_issued_at > 30/);
  assert.match(normalized, /drop function app_security\.set_user_context\(\s*text, uuid, bigint, integer, xid8, bigint, bigint, text, uuid, bytea\s*\)/);
});
