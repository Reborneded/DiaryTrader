import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  loadRlsContextKeyConfig,
  RlsContextKeyConfigError,
} from '../src/db/rlsContextKeyConfig';

const validKey = Buffer.alloc(32, 7).toString('base64');

test('RLS context key config accepts a canonical 32-byte key', () => {
  const config = loadRlsContextKeyConfig({
    RLS_CONTEXT_HMAC_KEY_ID: 'rls-v1',
    RLS_CONTEXT_HMAC_KEY_BASE64: validKey,
  });
  assert.equal(config.keyId, 'rls-v1');
  assert.deepEqual(config.secret, Buffer.alloc(32, 7));
});

test('RLS context key config rejects missing or malformed key IDs', () => {
  for (const keyId of [undefined, '', 'contains spaces', 'x'.repeat(65)]) {
    assert.throws(
      () => loadRlsContextKeyConfig({
        RLS_CONTEXT_HMAC_KEY_ID: keyId,
        RLS_CONTEXT_HMAC_KEY_BASE64: validKey,
      }),
      RlsContextKeyConfigError,
    );
  }
});

test('RLS context key config rejects malformed, non-canonical and wrong-length key material', () => {
  for (const encoded of [undefined, '', 'not base64!', Buffer.alloc(31, 7).toString('base64'), Buffer.alloc(33, 7).toString('base64')]) {
    assert.throws(
      () => loadRlsContextKeyConfig({
        RLS_CONTEXT_HMAC_KEY_ID: 'rls-v1',
        RLS_CONTEXT_HMAC_KEY_BASE64: encoded,
      }),
      RlsContextKeyConfigError,
    );
  }
});
