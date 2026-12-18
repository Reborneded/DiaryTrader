import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TELEGRAM_BOOTSTRAP_AUDIENCE,
  buildTelegramBootstrapPayload,
} from '../src/auth/telegramIdentity';

const valid = {
  keyId: 'rls-v1',
  telegramUserId: '123456789012345',
  backendPid: 1234,
  transactionId: '987654321',
  issuedAt: 1_800_000_000,
  expiresAt: 1_800_000_030,
  audience: TELEGRAM_BOOTSTRAP_AUDIENCE,
  requestId: 'f4b7f4a8-07a0-4b79-9f7d-09b891e0f6c1',
};

test('Telegram bootstrap assertion has a canonical, domain-separated payload', () => {
  const payload = buildTelegramBootstrapPayload(valid).toString('utf8');
  assert.equal(
    payload,
    [
      'diarytrader-telegram-bootstrap',
      'v1',
      TELEGRAM_BOOTSTRAP_AUDIENCE,
      'rls-v1',
      '123456789012345',
      '1234',
      '987654321',
      '1800000000',
      '1800000030',
      valid.requestId,
    ].join('|'),
  );
});

test('Telegram bootstrap rejects malformed or out-of-range Telegram IDs', () => {
  for (const telegramUserId of ['0', '-1', '01', '9223372036854775808', '1.5']) {
    assert.throws(
      () => buildTelegramBootstrapPayload({ ...valid, telegramUserId }),
      /Telegram user ID/,
    );
  }
});

test('Telegram bootstrap rejects a mismatched audience and invalid transaction identity', () => {
  assert.throws(
    () => buildTelegramBootstrapPayload({ ...valid, audience: 'other-purpose' }),
    /audience/,
  );
  assert.throws(
    () => buildTelegramBootstrapPayload({ ...valid, backendPid: 0 }),
    /backend PID/,
  );
  assert.throws(
    () => buildTelegramBootstrapPayload({ ...valid, transactionId: '0' }),
    /transaction ID/,
  );
});

test('Telegram bootstrap expiry is positive and capped at 30 seconds', () => {
  assert.throws(
    () => buildTelegramBootstrapPayload({ ...valid, expiresAt: valid.issuedAt }),
    /expiry/,
  );
  assert.throws(
    () => buildTelegramBootstrapPayload({ ...valid, expiresAt: valid.issuedAt + 31 }),
    /expiry/,
  );
});
