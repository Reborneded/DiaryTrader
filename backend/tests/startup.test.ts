import { spawnSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

const backendRoot = resolve(__dirname, '..');
const authEnvironmentNames = [
  'TELEGRAM_BOT_TOKEN',
  'JWT_KEYS',
  'JWT_KID',
  'JWT_PRIVATE_KEY_PEM',
  'JWT_PUBLIC_KEY_PEM',
  'JWT_ACTIVE_KID',
  'REFRESH_SUCCESSOR_KEYS',
  'LOGIN_ESCROW_KEYS',
  'INITDATA_FINGERPRINT_KEY_BASE64',
  'CSRF_SIGNING_KEY_ID',
  'CSRF_SIGNING_KEY_BASE64',
  'RATE_LIMIT_HMAC_KEY_BASE64',
  'AUTH_COOKIE_SAME_SITE',
  'PROBE_COOKIE_KEY_BASE64',
  'RLS_CONTEXT_HMAC_KEY_ID',
  'RLS_CONTEXT_HMAC_KEY_BASE64',
  'ALLOWED_ORIGINS',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
];

async function getAvailablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => (error ? reject(error) : resolveClose()));
  });
  return address.port;
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolveConnect) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      resolveConnect(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolveConnect(false);
    });
  });
}

function runProductionStartup(port: number, authOverrides: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env };
  for (const name of authEnvironmentNames) {
    delete env[name];
  }
  Object.assign(env, {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://app_api:unused@127.0.0.1:1/diarytrader',
    PORT: String(port),
    ...authOverrides,
  });

  return spawnSync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: backendRoot,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

test('production startup without auth config exits before listening', async () => {
  const port = await getAvailablePort();
  const result = runProductionStartup(port);

  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Authentication configuration is required in production/);
  assert.equal(await isPortListening(port), false);
});

test('production startup with invalid JWT PEM exits before listening', async () => {
  const port = await getAvailablePort();
  const privatePem = 'malformed-private-key';
  const result = runProductionStartup(port, {
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    JWT_KEYS: JSON.stringify([
      {
        kid: 'active',
        privateKeyPem: privatePem,
        publicKeyPem: 'malformed-public-key',
      },
    ]),
    JWT_ACTIVE_KID: 'active',
    REFRESH_SUCCESSOR_KEYS: JSON.stringify([
      { kid: 'successor', keyBase64: Buffer.alloc(32, 1).toString('base64') },
    ]),
    LOGIN_ESCROW_KEYS: JSON.stringify([{ kid: 'escrow', keyBase64: Buffer.alloc(32, 4).toString('base64') }]),
    INITDATA_FINGERPRINT_KEY_BASE64: Buffer.alloc(32, 5).toString('base64'),
    CSRF_SIGNING_KEY_ID: 'csrf-v1',
    CSRF_SIGNING_KEY_BASE64: Buffer.alloc(32, 6).toString('base64'),
    RATE_LIMIT_HMAC_KEY_BASE64: Buffer.alloc(32, 8).toString('base64'),
    AUTH_COOKIE_SAME_SITE: 'lax',
    PROBE_COOKIE_KEY_BASE64: Buffer.alloc(32, 2).toString('base64'),
    RLS_CONTEXT_HMAC_KEY_ID: 'rls-v1',
    RLS_CONTEXT_HMAC_KEY_BASE64: Buffer.alloc(32, 3).toString('base64'),
    ALLOWED_ORIGINS: 'https://example.test',
  });

  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /JWT public key "active" is not a valid ES256/);
  assert.doesNotMatch(result.stderr, /malformed-(private|public)-key/);
  assert.equal(await isPortListening(port), false);
});
