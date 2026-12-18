import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InitDataError, verifyInitData } from '../src/auth/telegramInitData';

const BOT_TOKEN = 'telegram-test-bot-token';
const NOW = 1_800_000_000;

function signedInitData(fields: readonly (readonly [string, string])[]): string {
  const dataCheckString = [...fields]
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return [...fields, ['hash', hash] as const]
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

function validFields(userJson = '{"id":123456789,"first_name":"Emil"}') {
  return [
    ['auth_date', String(NOW)] as const,
    ['query_id', 'AAEAAAE'] as const,
    ['user', userJson] as const,
  ];
}

test('accepts valid signed initData and preserves Telegram id as a string', () => {
  const verified = verifyInitData(signedInitData(validFields()), BOT_TOKEN, NOW);
  assert.equal(verified.user.id, '123456789');
  assert.equal(verified.user.firstName, 'Emil');
  assert.equal(verified.authDate, NOW);
});

test('rejects duplicate query parameter names', () => {
  const raw = signedInitData([...validFields(), ['auth_date', String(NOW)]]);
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /duplicate parameters/);
});

test('rejects duplicate query parameter names after URL decoding', () => {
  const raw = signedInitData(validFields()) + '&auth%5Fdate=' + String(NOW);
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /duplicate parameters/);
});

test('rejects duplicate hash parameters before selecting either value', () => {
  const raw = 'hash=' + 'a'.repeat(64) + '&hash=' + 'b'.repeat(64);
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /duplicate parameters/);
});

test('rejects duplicate top-level user.id properties even with a valid signature', () => {
  const user = '{"id":123456789,"first_name":"Emil","id":987654321}';
  const raw = signedInitData(validFields(user));
  assert.throws(
    () => verifyInitData(raw, BOT_TOKEN, NOW),
    (error: unknown) => {
      assert.ok(error instanceof InitDataError);
      assert.match(error.message, /duplicate top-level id/);
      return true;
    },
  );
});

test('rejects duplicate top-level id keys written with JSON unicode escapes', () => {
  const user = '{"id":123456789,"\\u0069d":987654321}';
  const raw = signedInitData(validFields(user));
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /duplicate top-level id/);
});

test('does not confuse nested id properties with the top-level Telegram id', () => {
  const user = '{"id":123456789,"metadata":{"id":987654321},"first_name":"Emil"}';
  const raw = signedInitData(validFields(user));
  assert.equal(verifyInitData(raw, BOT_TOKEN, NOW).user.id, '123456789');
});

test('rejects a user object without a top-level id', () => {
  const user = '{"metadata":{"id":123456789},"first_name":"Emil"}';
  const raw = signedInitData(validFields(user));
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /missing the id/);
});

test('rejects a duplicate user query parameter even if values differ', () => {
  const raw = signedInitData([...validFields(), ['user', '{"id":987654321}']]);
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /duplicate parameters/);
});

test('rejects an auth_date outside the safe integer range', () => {
  const fields = validFields().map(([key, value]) =>
    key === 'auth_date' ? [key, '9007199254740992'] as const : [key, value] as const,
  );
  const raw = signedInitData(fields);
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /valid auth_date/);
});

test('rejects an invalid signature', () => {
  const raw = signedInitData(validFields()).replace(/hash=[^&]+/, `hash=${'0'.repeat(64)}`);
  assert.throws(() => verifyInitData(raw, BOT_TOKEN, NOW), /signature mismatch/);
});
