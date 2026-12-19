import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import type { JWTPayload } from 'jose';
import { loadAuthKeys } from '../src/auth/keys';
import { signAccessToken, verifyAccessToken } from '../src/auth/jwt';
import type { AuthConfig } from '../src/config/env';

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
};

const validSub = '12a022c0-59ad-4936-b376-375868e5f902';
const validSid = 'a7d29e5c-b938-4e16-9291-c28ea6f6759e';

async function setup() {
  const keys = await loadAuthKeys(config);
  const signingKey = keys.jwtKeyById.get('active')?.privateKey;
  assert.ok(signingKey);
  return { keys, signingKey };
}

async function makeToken(payload: JWTPayload): Promise<string> {
  const { signingKey } = await setup();
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'ES256', kid: 'active' })
    .setIssuer(config.jwtIssuer)
    .setAudience(config.jwtAudience)
    .sign(signingKey);
}

function validPayload(overrides: JWTPayload = {}): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: validSub,
    sid: validSid,
    jti: 'f4b7f4a8-07a0-4b79-9f7d-09b891e0f6c1',
    iat: now,
    exp: now + 300,
    ...overrides,
  };
}

test('valid access token has required UUID and timestamp claims', async () => {
  const { keys } = await setup();
  const token = await signAccessToken(keys, config, { sub: validSub, sid: validSid });
  assert.deepEqual(await verifyAccessToken(keys, config, token), { sub: validSub, sid: validSid });
});

test('rejects a token missing each required claim', async (t) => {
  const { keys } = await setup();
  for (const claim of ['sub', 'sid', 'jti', 'iat', 'exp'] as const) {
    await t.test(`missing ${claim}`, async () => {
      const payload = validPayload();
      delete payload[claim];
      const token = await makeToken(payload);
      await assert.rejects(() => verifyAccessToken(keys, config, token));
    });
  }
});

test('rejects malformed UUID claims', async (t) => {
  const { keys } = await setup();
  for (const claim of ['sub', 'sid', 'jti'] as const) {
    await t.test(`invalid ${claim}`, async () => {
      const token = await makeToken(validPayload({ [claim]: 'not-a-uuid' }));
      await assert.rejects(() => verifyAccessToken(keys, config, token), /invalid UUID/);
    });
  }
});

test('rejects non-integer timestamps', async (t) => {
  const { keys } = await setup();
  const now = Math.floor(Date.now() / 1000);
  const invalidValues = { iat: now + 1.5, exp: now + 300.5 };
  for (const claim of ['iat', 'exp'] as const) {
    await t.test(`fractional ${claim}`, async () => {
      const token = await makeToken(validPayload({ [claim]: invalidValues[claim] }));
      await assert.rejects(() => verifyAccessToken(keys, config, token), /invalid timestamps/);
    });
  }
});

test('rejects an expiration that is not after issuance', async () => {
  const { keys } = await setup();
  const now = Math.floor(Date.now() / 1000);
  // Keep both claims comfortably in the future so jose's expiration check
  // cannot win the race before the custom exp > iat invariant is evaluated.
  const token = await makeToken(validPayload({ iat: now + 30, exp: now + 20 }));
  await assert.rejects(() => verifyAccessToken(keys, config, token), /invalid timestamps/);
});

test('rejects an access-token lifetime above five minutes', async () => {
  const { keys } = await setup();
  const now = Math.floor(Date.now() / 1000);
  const token = await makeToken(validPayload({ iat: now, exp: now + 301 }));
  await assert.rejects(() => verifyAccessToken(keys, config, token), /lifetime exceeds/);
});

test('rejects an iat more than the allowed clock skew in the future', async () => {
  const { keys } = await setup();
  const now = Math.floor(Date.now() / 1000);
  // Leave a full-minute margin beyond the allowed skew to avoid a second-boundary race.
  const token = await makeToken(validPayload({ iat: now + 120, exp: now + 420 }));
  await assert.rejects(() => verifyAccessToken(keys, config, token), /too far in the future/);
});

test('rejects an access token issued more than five minutes plus clock skew ago', async () => {
  const { keys } = await setup();
  const now = Math.floor(Date.now() / 1000);
  const token = await makeToken(validPayload({ iat: now - 361, exp: now - 61 }));
  await assert.rejects(() => verifyAccessToken(keys, config, token));
});
