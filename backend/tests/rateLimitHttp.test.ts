import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { test } from 'node:test';
import type { AppDependencies } from '../src/app';
import type { AuthConfig, AppConfig } from '../src/config/env';
import type { Database } from '../src/db/pool';
import { enforceIpRateLimit, enforceIdentifierRateLimit } from '../src/http/rateLimitHttp';

function dependencies(query: (sql: string, values: readonly unknown[]) => Promise<unknown>,
  trustedProxyCidrs: readonly string[] = []): AppDependencies {
  const auth: AuthConfig = {
    botToken: 'test',
    jwtIssuer: 'issuer',
    jwtAudience: 'audience',
    jwtKeys: [],
    jwtActiveKid: 'active',
    refreshSuccessorKeys: [],
    loginEscrowKeys: [],
    initDataFingerprintKeyBase64: Buffer.alloc(32, 1).toString('base64'),
    csrfSigningKeyId: 'csrf-v1',
    csrfSigningKeyBase64: Buffer.alloc(32, 2).toString('base64'),
    rateLimitHmacKeyBase64: Buffer.alloc(32, 3).toString('base64'),
    trustedProxyCidrs,
    probeKeyBase64: Buffer.alloc(32, 4).toString('base64'),
    rlsContextKeyId: 'rls-v1',
    rlsContextKeyBase64: Buffer.alloc(32, 5).toString('base64'),
    cookieSameSite: 'lax',
    allowedOrigins: ['https://app.example.test'],
  };
  const config: AppConfig = {
    nodeEnv: 'test',
    port: 3001,
    logLevel: 'error',
    databaseUrl: 'postgres://test:test@localhost:5432/test',
    dbPoolMax: 1,
    auth,
  };
  const db = {
    pool: { query },
    ping: async () => true,
    close: async () => undefined,
  } as unknown as Database;
  return { config, db };
}

function request(peer: string, forwarded?: string): IncomingMessage {
  const rawHeaders = forwarded === undefined ? [] : ['X-Forwarded-For', forwarded];
  return {
    socket: { remoteAddress: peer },
    rawHeaders,
    headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  } as unknown as IncomingMessage;
}

test('HTTP IP limiter hashes the normalized socket peer before PostgreSQL', async () => {
  let params: readonly unknown[] = [];
  const deps = dependencies(async (_sql, values) => {
    params = values;
    return { rowCount: 1, rows: [{ allowed: true, remaining: 9, retry_after_seconds: 12 }] };
  });

  await enforceIpRateLimit(request('::ffff:127.0.0.1', '203.0.113.8'), deps, 'auth.login.ip');

  assert.equal(params[0], 'auth.login.ip');
  assert.ok(Buffer.isBuffer(params[1]));
  assert.equal((params[1] as Buffer).length, 32);
  assert.notEqual((params[1] as Buffer).toString('utf8'), '127.0.0.1');
});

test('HTTP IP limiter trusts forwarded address only from configured proxy CIDR', async () => {
  const hashes: Buffer[] = [];
  const deps = dependencies(async (_sql, values) => {
    hashes.push(values[1] as Buffer);
    return { rowCount: 1, rows: [{ allowed: true, remaining: 9, retry_after_seconds: 12 }] };
  }, ['127.0.0.1/32']);

  await enforceIpRateLimit(request('127.0.0.1', '203.0.113.8'), deps, 'auth.login.ip');
  await enforceIpRateLimit(request('127.0.0.2', '203.0.113.8'), deps, 'auth.login.ip');

  assert.notDeepEqual(hashes[0], hashes[1]);
});

test('HTTP IP limiter rejects ambiguous forwarded header from a trusted proxy', async () => {
  const deps = dependencies(async () => {
    throw new Error('Database must not be called for malformed forwarded address');
  }, ['127.0.0.1/32']);

  await assert.rejects(
    enforceIpRateLimit(request('127.0.0.1', '203.0.113.8, 198.51.100.4'), deps, 'auth.login.ip'),
    /Malformed forwarded client address/,
  );
});

test('HTTP identity limiter fails closed on database failure', async () => {
  const deps = dependencies(async () => {
    throw new Error('database unavailable');
  });

  await assert.rejects(
    enforceIdentifierRateLimit(deps, 'auth.login.identity', 'telegram:123456'),
    /database unavailable/,
  );
});
