import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthKeyError, loadAuthKeys } from '../src/auth/keys';
import { signAccessToken, verifyAccessToken } from '../src/auth/jwt';
import type { AuthConfig, JwtKeyConfig } from '../src/config/env';

function generateEcPair(namedCurve = 'prime256v1'): {
  privateKeyPem: string;
  publicKeyPem: string;
} {
  const pair = generateKeyPairSync('ec', {
    namedCurve,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    privateKeyPem: pair.privateKey,
    publicKeyPem: pair.publicKey,
  };
}

const activePair = generateEcPair();
const verifyOnlyPair = generateEcPair();

function makeAuthConfig(
  jwtKeys: readonly JwtKeyConfig[] = [
    { kid: 'active', ...activePair },
    { kid: 'verify-only', publicKeyPem: verifyOnlyPair.publicKeyPem },
  ],
  overrides: Partial<AuthConfig> = {},
): AuthConfig {
  return {
    botToken: 'test-bot-token',
    jwtIssuer: 'diarytrader-test',
    jwtAudience: 'diarytrader-api-test',
    jwtKeys,
    jwtActiveKid: 'active',
    refreshSuccessorKeys: [
      { kid: 'successor', keyBase64: Buffer.alloc(32, 1).toString('base64') },
    ],
    loginEscrowKeys: [{ kid: 'escrow', keyBase64: Buffer.alloc(32, 4).toString('base64') }],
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
    ...overrides,
  };
}

test('active JWT signing key loads and public-only verify key remains usable', async () => {
  const config = makeAuthConfig();
  const keys = await loadAuthKeys(config);
  const activeKey = keys.jwtKeyById.get('active');
  const verifyOnlyKey = keys.jwtKeyById.get('verify-only');

  assert.ok(activeKey?.privateKey);
  assert.ok(verifyOnlyKey?.publicKey);
  assert.equal(verifyOnlyKey?.privateKey, undefined);

  const claims = {
    sub: '12a022c0-59ad-4936-b376-375868e5f902',
    sid: 'a7d29e5c-b938-4e16-9291-c28ea6f6759e',
  };
  const token = await signAccessToken(keys, config, claims);
  assert.deepEqual(await verifyAccessToken(keys, config, token), claims);
});

test('active JWT key without a private key is rejected', async () => {
  const config = makeAuthConfig([
    { kid: 'active', publicKeyPem: activePair.publicKeyPem },
  ]);

  await assert.rejects(() => loadAuthKeys(config), AuthKeyError);
});

test('malformed public PEM is rejected without echoing key material', async () => {
  const malformedPem = 'not-a-private-secret';
  const config = makeAuthConfig([
    {
      kid: 'active',
      privateKeyPem: activePair.privateKeyPem,
      publicKeyPem: malformedPem,
    },
  ]);

  await assert.rejects(
    () => loadAuthKeys(config),
    (error: unknown) => {
      assert.ok(error instanceof AuthKeyError);
      assert.doesNotMatch(error.message, /not-a-private-secret/);
      return true;
    },
  );
});

test('a non-P-256 public key is rejected', async () => {
  const p384Pair = generateEcPair('secp384r1');
  const config = makeAuthConfig([
    {
      kid: 'active',
      privateKeyPem: p384Pair.privateKeyPem,
      publicKeyPem: p384Pair.publicKeyPem,
    },
  ]);

  await assert.rejects(() => loadAuthKeys(config), AuthKeyError);
});

test('a mismatched active private/public pair is rejected', async () => {
  const config = makeAuthConfig([
    {
      kid: 'active',
      privateKeyPem: activePair.privateKeyPem,
      publicKeyPem: verifyOnlyPair.publicKeyPem,
    },
  ]);

  await assert.rejects(
    () => loadAuthKeys(config),
    /private\/public key pair does not match/,
  );
});

test('duplicate JWT key IDs are rejected', async () => {
  const config = makeAuthConfig([
    { kid: 'active', ...activePair },
    { kid: 'active', ...verifyOnlyPair },
  ]);

  await assert.rejects(() => loadAuthKeys(config), /JWT key ids must be unique/);
});

test('invalid successor AES key is rejected', async () => {
  const config = makeAuthConfig(undefined, {
    refreshSuccessorKeys: [{ kid: 'successor', keyBase64: 'not-base64' }],
  });

  await assert.rejects(() => loadAuthKeys(config), /32-byte AES-256 key/);
});

test('invalid rate-limit HMAC key is rejected', async () => {
  const config = makeAuthConfig(undefined, { rateLimitHmacKeyBase64: 'not-base64' });
  await assert.rejects(() => loadAuthKeys(config), /RATE_LIMIT_HMAC_KEY_BASE64/);
});

test('invalid probe key is rejected', async () => {
  const config = makeAuthConfig(undefined, { probeKeyBase64: 'not-base64' });

  await assert.rejects(() => loadAuthKeys(config), /PROBE_COOKIE_KEY_BASE64/);
});

test('an active JWT key ID that is not configured is rejected', async () => {
  const config = makeAuthConfig(undefined, { jwtActiveKid: 'missing' });

  await assert.rejects(() => loadAuthKeys(config), /active JWT key is not loaded/);
});

test('RLS context signing key is loaded as independent 32-byte key material', async () => {
  const keys = await loadAuthKeys(makeAuthConfig());
  assert.equal(keys.rlsContextKey.keyId, 'rls-v1');
  assert.deepEqual(keys.rlsContextKey.secret, Buffer.alloc(32, 3));
  assert.deepEqual(keys.rateLimitHmacKey, Buffer.alloc(32, 8));
});

test('invalid RLS context key id is rejected by the key loader', async () => {
  const config = makeAuthConfig(undefined, { rlsContextKeyId: 'bad|key' });
  await assert.rejects(() => loadAuthKeys(config), /RLS_CONTEXT_HMAC_KEY_ID/);
});

test('invalid RLS context signing key is rejected', async () => {
  const config = makeAuthConfig(undefined, { rlsContextKeyBase64: 'invalid' });
  await assert.rejects(() => loadAuthKeys(config), /RLS_CONTEXT_HMAC_KEY_BASE64/);
});
