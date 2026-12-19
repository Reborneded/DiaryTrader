import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { authRoutes } from '../src/http/routes/auth';
import type { AppDependencies } from '../src/app';
import type { AuthConfig, AppConfig } from '../src/config/env';
import type { AuthKeys } from '../src/auth/keys';
import type { Database } from '../src/db/pool';

function setup(): {
  deps: AppDependencies;
  headers: Map<string, string | readonly string[]>;
  response: ServerResponse;
  getBody: () => string;
} {
  const auth: AuthConfig = {
    botToken: 'test-token',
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
    trustedProxyCidrs: [],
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
    dbPoolMax: 2,
    auth,
  };
  const pool = {
    query: async () => ({
      rowCount: 1,
      rows: [{ allowed: true, remaining: 59, retry_after_seconds: 60 }],
    }),
  };
  const db = { pool, ping: async () => true, close: async () => undefined } as unknown as Database;
  const keys = {
    jwtKeys: [{ publicJwk: { kty: 'EC', crv: 'P-256', kid: 'active', use: 'sig', alg: 'ES256' } }],
    csrfSigningKeyId: 'csrf-v1',
    csrfSigningKey: Buffer.alloc(32, 2),
    rateLimitHmacKey: Buffer.alloc(32, 3),
    probeKey: Buffer.alloc(32, 4),
  } as unknown as AuthKeys;
  const deps: AppDependencies = { config, db, authKeys: keys };
  const headers = new Map<string, string | readonly string[]>();
  let body = '';
  const responseState = { headersSent: false, statusCode: 0 };
  const response = {
    get headersSent() { return responseState.headersSent; },
    set statusCode(value: number) { responseState.statusCode = value; },
    get statusCode() { return responseState.statusCode; },
    setHeader(name: string, value: string | readonly string[]) {
      headers.set(name.toLowerCase(), value);
      return response;
    },
    end(value?: string) {
      body = value ?? '';
      responseState.headersSent = true;
      return response;
    },
  } as unknown as ServerResponse;
  return { deps, headers, response, getBody: () => body };
}

function request(method: string, url: string, origin?: string): IncomingMessage {
  const rawHeaders = origin === undefined ? [] : ['Origin', origin];
  return {
    method,
    url,
    rawHeaders,
    headers: origin === undefined ? {} : { origin },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;
}

test('cookie probe confirms HttpOnly cookie round-trip and clears its short-lived cookie', async () => {
  const first = setup();
  await authRoutes(
    request('POST', '/api/v1/auth/cookie-probe', 'https://app.example.test'),
    first.response,
    first.deps,
  );
  const firstCookie = String(first.headers.get('set-cookie'));
  assert.match(firstCookie, /^dt_probe=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43};/);
  assert.match(firstCookie, /HttpOnly/);
  assert.match(firstCookie, /SameSite=Lax/);
  assert.match(firstCookie, /Max-Age=(?:59|60)/);
  assert.match(firstCookie, /Path=\/api\/v1\/auth/);
  assert.doesNotMatch(firstCookie, /Domain=/i);

  const cookieValue = /^dt_probe=([^;]+)/.exec(firstCookie)?.[1];
  assert.ok(cookieValue);
  const second = setup();
  const secondRequest = request('POST', '/api/v1/auth/cookie-probe', 'https://app.example.test');
  (secondRequest as unknown as { rawHeaders: string[] }).rawHeaders = [
    'Origin', 'https://app.example.test', 'Cookie', `dt_probe=${cookieValue}`,
  ];
  (secondRequest as unknown as { headers: Record<string, string> }).headers.cookie = `dt_probe=${cookieValue}`;
  await authRoutes(secondRequest, second.response, second.deps);
  assert.deepEqual(JSON.parse(second.getBody()), { supported: true });
  assert.match(String(second.headers.get('set-cookie')), /Max-Age=0/);
});

test('cookie probe rejects an unlisted Origin', async () => {
  const { deps, response } = setup();
  await assert.rejects(
    async () => authRoutes(
      request('POST', '/api/v1/auth/cookie-probe', 'https://attacker.example'),
      response,
      deps,
    ),
    (error: unknown) => error instanceof Error && 'statusCode' in error &&
      (error as { statusCode: number }).statusCode === 403,
  );
});

test('GET /api/v1/auth/csrf issues a no-store anonymous CSRF token and cookie', async () => {
  const { deps, headers, response, getBody } = setup();
  const handled = await authRoutes(
    request('GET', '/api/v1/auth/csrf', 'https://app.example.test'),
    response,
    deps,
  );
  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.match(String(headers.get('set-cookie')), /dt_csrf=v1\./);
  assert.match(String(headers.get('set-cookie')), /Path=\/api\/v1(?:;|$)/);
  const payload = JSON.parse(getBody()) as { csrfToken: string; expiresIn: number };
  assert.match(payload.csrfToken, /^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
  assert.ok(payload.expiresIn >= 299 && payload.expiresIn <= 300);
});

test('GET /api/v1/auth/jwks returns only configured public JWKs', async () => {
  const { deps, headers, response, getBody } = setup();
  const handled = await authRoutes(request('GET', '/api/v1/auth/jwks'), response, deps);
  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.equal(headers.get('cache-control'), 'no-store');
  const payload = JSON.parse(getBody()) as { keys: Array<Record<string, unknown>> };
  assert.equal(payload.keys.length, 1);
  assert.equal(payload.keys[0]?.kid, 'active');
  assert.equal('d' in (payload.keys[0] ?? {}), false);
});

test('CSRF bootstrap rejects an unlisted Origin before touching the limiter', async () => {
  const { deps, response } = setup();
  await assert.rejects(
    async () => authRoutes(
      request('GET', '/api/v1/auth/csrf', 'https://attacker.example'),
      response,
      deps,
    ),
    (error: unknown) => error instanceof Error && 'statusCode' in error &&
      (error as { statusCode: number }).statusCode === 403,
  );
});

test('CSRF bootstrap does not replace a session cookie when refresh credentials are incomplete', async () => {
  const { deps, response } = setup();
  const req = request('GET', '/api/v1/auth/csrf', 'https://app.example.test');
  (req as unknown as { rawHeaders: string[] }).rawHeaders = [
    'Origin', 'https://app.example.test',
    'Cookie', 'dt_refresh=' + 'A'.repeat(43),
  ];
  (req as unknown as { headers: Record<string, string> }).headers.cookie =
    'dt_refresh=' + 'A'.repeat(43);
  await assert.rejects(
    async () => authRoutes(req, response, deps),
    (error: unknown) => error instanceof Error && 'statusCode' in error &&
      (error as { statusCode: number }).statusCode === 401,
  );
});

test('logout rejects an invalid bearer access token as unauthenticated', async () => {
  const { deps, response } = setup();
  const req = request('POST', '/api/v1/auth/logout', 'https://app.example.test');
  (req as unknown as { rawHeaders: string[] }).rawHeaders = [
    'Origin', 'https://app.example.test',
    'Authorization', 'Bearer invalid-token',
  ];
  (req as unknown as { headers: Record<string, string> }).headers.authorization = 'Bearer invalid-token';
  await assert.rejects(
    async () => authRoutes(req, response, deps),
    (error: unknown) => error instanceof Error && 'statusCode' in error &&
      (error as { statusCode: number }).statusCode === 401,
  );
});


test('POST /api/v1/auth/csrf supports browser same-origin bootstrap and scopes CSRF to the API prefix', async () => {
  const { deps, headers, response, getBody } = setup();
  const handled = await authRoutes(
    request('POST', '/api/v1/auth/csrf', 'https://app.example.test'),
    response,
    deps,
  );
  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  assert.match(String(headers.get('set-cookie')), /Path=\/api\/v1(?:;|$)/);
  const payload = JSON.parse(getBody()) as { csrfToken: string };
  assert.match(payload.csrfToken, /^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
});
