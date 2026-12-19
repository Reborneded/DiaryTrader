import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { loadAuthKeys } from '../src/auth/keys';
import type { AuthConfig } from '../src/config/env';
import {
  createAnonymousCsrfToken,
  createSessionCsrfToken,
  verifyAnonymousCsrfPair,
  verifySessionCsrfPair,
} from '../src/auth/csrf';
import { fingerprintVerifiedInitData } from '../src/auth/initDataFingerprint';
import { decryptLoginEscrow, encryptLoginEscrow } from '../src/auth/loginEscrowCrypto';
import { generateRefreshBindingValue, hashRefreshBinding } from '../src/auth/tokens';

const pair = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const config: AuthConfig = {
  botToken: 'test-bot-token',
  jwtIssuer: 'diarytrader-test',
  jwtAudience: 'diarytrader-api-test',
  jwtKeys: [{ kid: 'active', privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey }],
  jwtActiveKid: 'active',
  refreshSuccessorKeys: [{ kid: 'successor', keyBase64: Buffer.alloc(32, 1).toString('base64') }],
  loginEscrowKeys: [
    { kid: 'escrow-v1', keyBase64: Buffer.alloc(32, 4).toString('base64') },
    { kid: 'escrow-old', keyBase64: Buffer.alloc(32, 7).toString('base64') },
  ],
  initDataFingerprintKeyBase64: Buffer.alloc(32, 5).toString('base64'),
  csrfSigningKeyId: 'csrf-v1',
  csrfSigningKeyBase64: Buffer.alloc(32, 6).toString('base64'),
  rateLimitHmacKeyBase64: Buffer.alloc(32, 8).toString('base64'),
  trustedProxyCidrs: [],
  probeKeyBase64: Buffer.alloc(32, 2).toString('base64'),
  rlsContextKeyId: 'rls-v1',
  rlsContextKeyBase64: Buffer.alloc(32, 3).toString('base64'),
  cookieSameSite: 'lax',
  allowedOrigins: ['https://example.test'],
};

async function keys() {
  return loadAuthKeys(config);
}

const sessionId = 'a7d29e5c-b938-4e16-9291-c28ea6f6759e';
const fingerprint = 'a'.repeat(64);

test('loads independent fingerprint, login escrow and CSRF key material', async () => {
  const loaded = await keys();
  assert.equal(loaded.activeLoginEscrowKid, 'escrow-v1');
  assert.deepEqual(loaded.loginEscrowKeyById.get('escrow-v1')?.key, Buffer.alloc(32, 4));
  assert.deepEqual(loaded.initDataFingerprintKey, Buffer.alloc(32, 5));
  assert.equal(loaded.csrfSigningKeyId, 'csrf-v1');
  assert.deepEqual(loaded.csrfSigningKey, Buffer.alloc(32, 6));
  assert.notDeepEqual(loaded.initDataFingerprintKey, loaded.csrfSigningKey);
  assert.notDeepEqual(loaded.loginEscrowKeyById.get('escrow-v1')?.key, loaded.successorKeyById.get('successor')?.key);
});

test('initData fingerprint is keyed, domain-separated and stable for canonical input', async () => {
  const loaded = await keys();
  const verified = {
    authDate: 1_800_000_000,
    user: { id: '123456789' },
    dataCheckString: 'auth_date=1800000000\nquery_id=abc\nuser={"id":123456789}',
  };
  const first = fingerprintVerifiedInitData(loaded, verified);
  const second = fingerprintVerifiedInitData(loaded, { ...verified });
  const changed = fingerprintVerifiedInitData(loaded, {
    ...verified,
    dataCheckString: verified.dataCheckString + '\nextra=value',
  });
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(first, second);
  assert.notEqual(first, changed);
  assert.notEqual(first, verified.dataCheckString);
});

test('anonymous CSRF proof requires matching cookie and header', async () => {
  const loaded = await keys();
  const token = createAnonymousCsrfToken(loaded);
  assert.equal(verifyAnonymousCsrfPair(loaded, token, token), true);
  assert.equal(verifyAnonymousCsrfPair(loaded, token, token + 'x'), false);
  assert.equal(verifyAnonymousCsrfPair(loaded, token, undefined), false);
  assert.equal(verifyAnonymousCsrfPair(loaded, token.slice(0, -1) + 'x', token.slice(0, -1) + 'x'), false);
});

test('session CSRF proof is deterministic and bound to session ID and nonce', async () => {
  const loaded = await keys();
  const nonce = randomBytes(32);
  const token = createSessionCsrfToken(loaded, sessionId, nonce);
  assert.equal(token, createSessionCsrfToken(loaded, sessionId, nonce));
  assert.equal(verifySessionCsrfPair(loaded, sessionId, nonce, token, token), true);
  assert.equal(verifySessionCsrfPair(loaded, randomUUID(), nonce, token, token), false);
  assert.equal(verifySessionCsrfPair(loaded, sessionId, randomBytes(32), token, token), false);
  assert.equal(verifySessionCsrfPair(loaded, sessionId, nonce, token, token + 'x'), false);
  assert.equal(verifyAnonymousCsrfPair(loaded, token, token), false);
});

test('login recovery escrow encrypts both initial credentials and authenticates context', async () => {
  const loaded = await keys();
  const credentials = {
    refreshToken: randomBytes(32).toString('base64url'),
    bindingValue: randomBytes(32).toString('base64url'),
  };
  const encrypted = encryptLoginEscrow(loaded, credentials, fingerprint, sessionId);
  assert.equal(encrypted.keyId, 'escrow-v1');
  assert.equal(encrypted.nonce.length, 12);
  assert.deepEqual(decryptLoginEscrow(loaded, encrypted, fingerprint, sessionId), credentials);
  assert.equal(decryptLoginEscrow(loaded, encrypted, 'b'.repeat(64), sessionId), undefined);
  assert.equal(decryptLoginEscrow(loaded, encrypted, fingerprint, randomUUID()), undefined);
  assert.equal(decryptLoginEscrow(loaded, {
    ...encrypted,
    ciphertext: Buffer.from(encrypted.ciphertext).fill(0),
  }, fingerprint, sessionId), undefined);
});

test('refresh-binding value is independent 256-bit material and only its digest is suitable for storage', () => {
  const first = generateRefreshBindingValue();
  const second = generateRefreshBindingValue();
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first, second);
  const digest = hashRefreshBinding(first);
  assert.equal(digest.length, 32);
  assert.notEqual(digest.toString('base64url'), first);
});

test('CSRF signing key id is part of the signed domain', async () => {
  const loaded = await keys();
  const token = createAnonymousCsrfToken(loaded);
  const rotated = await loadAuthKeys({ ...config, csrfSigningKeyId: 'csrf-v2' });
  assert.equal(verifyAnonymousCsrfPair(rotated, token, token), false);
});
