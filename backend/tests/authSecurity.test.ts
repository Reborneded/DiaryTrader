import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { AuthConfig } from '../src/config/env';
import {
  AuthHttpError,
  clearSessionAuthCookies,
  parseAuthCookies,
  readJsonStringObject,
  readSingleHeader,
  requireExactOrigin,
  setSessionAuthCookies,
} from '../src/http/authSecurity';

function request(
  rawHeaders: string[],
  headers: Record<string, string | string[] | undefined> = {},
): IncomingMessage {
  return { rawHeaders, headers } as unknown as IncomingMessage;
}

function config(cookieSameSite: 'lax' | 'strict' | 'none' = 'lax'): AuthConfig {
  return {
    botToken: 'test',
    jwtIssuer: 'issuer',
    jwtAudience: 'audience',
    jwtKeys: [],
    jwtActiveKid: 'active',
    refreshSuccessorKeys: [],
    loginEscrowKeys: [],
    initDataFingerprintKeyBase64: Buffer.alloc(32).toString('base64'),
    csrfSigningKeyId: 'csrf-v1',
    csrfSigningKeyBase64: Buffer.alloc(32).toString('base64'),
    rateLimitHmacKeyBase64: Buffer.alloc(32, 8).toString('base64'),
    trustedProxyCidrs: [],
    probeKeyBase64: Buffer.alloc(32).toString('base64'),
    rlsContextKeyId: 'rls-v1',
    rlsContextKeyBase64: Buffer.alloc(32).toString('base64'),
    cookieSameSite,
    allowedOrigins: ['https://app.example.test'],
  };
}

function responseRecorder(): ServerResponse & { headers: Map<string, string | string[]> } {
  const headers = new Map<string, string | string[]>();
  return {
    headers,
    setHeader(name: string, value: string | string[]) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
  } as unknown as ServerResponse & { headers: Map<string, string | string[]> };
}

test('Origin must be one exact configured origin', () => {
  const req = request(['Origin', 'https://app.example.test'], {
    origin: 'https://app.example.test',
  });
  assert.equal(requireExactOrigin(req, ['https://app.example.test']), 'https://app.example.test');
  assert.throws(
    () => requireExactOrigin(request([], {}), ['https://app.example.test']),
    (error: unknown) => error instanceof AuthHttpError && error.statusCode === 403,
  );
  assert.throws(
    () => requireExactOrigin(request(['Origin', 'https://app.example.test', 'Origin', 'https://evil.test']), [
      'https://app.example.test',
    ]),
    /Malformed request/,
  );
  assert.throws(
    () => requireExactOrigin(request(['Origin', 'https://app.example.test/path']), [
      'https://app.example.test/path',
    ]),
    /not allowed/,
  );
});

test('Cookie parser rejects duplicate names and malformed auth values', () => {
  const valid = request(
    ['Cookie', 'dt_refresh=' + 'a'.repeat(43) + '; dt_refresh_binding=' + 'b'.repeat(43) +
      '; dt_csrf=v1.' + 'c'.repeat(43) + '.' + 'd'.repeat(43) +
      '; dt_probe=' + 'e'.repeat(43) + '.' + 'f'.repeat(43)],
    {},
  );
  const cookies = parseAuthCookies(valid);
  assert.equal(cookies.refreshToken, 'a'.repeat(43));
  assert.equal(cookies.bindingValue, 'b'.repeat(43));
  assert.equal(cookies.csrfToken, 'v1.' + 'c'.repeat(43) + '.' + 'd'.repeat(43));
  assert.equal(cookies.probeValue, 'e'.repeat(43) + '.' + 'f'.repeat(43));

  assert.throws(
    () => parseAuthCookies(request(['Cookie', 'dt_refresh=' + 'a'.repeat(43) + '; dt_refresh=' + 'b'.repeat(43)])),
    /Malformed authentication cookies/,
  );
  assert.throws(
    () => parseAuthCookies(request(['Cookie', 'dt_refresh=bad'])),
    /Malformed authentication cookies/,
  );
  assert.throws(
    () => parseAuthCookies(request(['Cookie', 'dt_probe=bad'])),
    /Malformed authentication cookies/,
  );
  assert.throws(
    () => parseAuthCookies(request(['Cookie', 'x=1; x=2'])),
    /Malformed authentication cookies/,
  );
  assert.throws(
    () => parseAuthCookies(request(['Cookie', 'dt_refresh=' + 'a'.repeat(43), 'Cookie', 'dt_csrf=x'])),
    /Malformed authentication cookies/,
  );
});

test('JSON body parser rejects duplicate decoded keys, nested values and trailing commas', async () => {
  const makeRequest = (body: string) => {
    const stream = Readable.from([Buffer.from(body)]);
    Object.assign(stream, {
      rawHeaders: ['Content-Type', 'application/json'],
      headers: { 'content-type': 'application/json' },
    });
    return stream as unknown as IncomingMessage;
  };

  const valid = await readJsonStringObject(
    makeRequest('{"initData":"abc","idempotencyKey":"key","recoverySecret":"secret"}'),
    ['initData', 'idempotencyKey', 'recoverySecret'],
    ['initData', 'idempotencyKey', 'recoverySecret'],
  );
  assert.equal(valid.initData, 'abc');

  await assert.rejects(
    () => readJsonStringObject(
      makeRequest('{"initData":"a","\\u0069nitData":"b"}'),
      ['initData'],
      ['initData'],
    ),
    /Malformed JSON body/,
  );
  await assert.rejects(
    () => readJsonStringObject(makeRequest('{"initData":{"nested":"x"}}'), ['initData'], ['initData']),
    /Malformed JSON body/,
  );
  await assert.rejects(
    () => readJsonStringObject(makeRequest('{"initData":"x",}'), ['initData'], ['initData']),
    /Malformed JSON body/,
  );
});

test('cookie serializer emits host-only cookies with explicit SameSite and correct HttpOnly flags', () => {
  const res = responseRecorder();
  const expires = new Date(Date.now() + 60_000);
  setSessionAuthCookies(res, config('lax'), true, {
    refreshToken: 'a'.repeat(43),
    bindingValue: 'b'.repeat(43),
    csrfToken: 'v1.' + 'c'.repeat(43) + '.' + 'd'.repeat(43),
    refreshExpiresAt: expires,
    bindingExpiresAt: expires,
  });
  const cookies = res.headers.get('set-cookie');
  assert.ok(Array.isArray(cookies));
  assert.equal(cookies.length, 3);
  assert.match(cookies[0] as string, /HttpOnly/);
  assert.match(cookies[1] as string, /HttpOnly/);
  assert.doesNotMatch(cookies[2] as string, /HttpOnly/);
  assert.match(cookies[0] as string, /Path=\/api\/v1\/auth/);
  assert.match(cookies[1] as string, /Path=\/api\/v1\/auth/);
  assert.match(cookies[2] as string, /Path=\/api\/v1(?:;|$)/);
  for (const cookie of cookies) {
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Secure/);
    assert.doesNotMatch(cookie, /Domain=/i);
  }

  const noneRes = responseRecorder();
  setSessionAuthCookies(noneRes, config('none'), false, {
    refreshToken: 'a'.repeat(43),
    bindingValue: 'b'.repeat(43),
    csrfToken: 'v1.' + 'c'.repeat(43) + '.' + 'd'.repeat(43),
    refreshExpiresAt: expires,
    bindingExpiresAt: expires,
  });
  assert.match((noneRes.headers.get('set-cookie') as string[])[0] as string, /SameSite=None; .*Secure/);

  const clearRes = responseRecorder();
  clearSessionAuthCookies(clearRes, config(), false);
  const clearedCookies = clearRes.headers.get('set-cookie') as string[];
  assert.ok(clearedCookies.every((cookie) => /Max-Age=0/.test(cookie)));
  assert.ok(clearedCookies.find((cookie) => cookie.startsWith('dt_csrf='))?.includes('Path=/api/v1;'));
  assert.ok(clearedCookies.filter((cookie) => !cookie.startsWith('dt_csrf=')).every((cookie) => cookie.includes('Path=/api/v1/auth')));
});

test('single-header reader rejects duplicate Origin and content-type lines', () => {
  assert.throws(
    () => readSingleHeader(request(['Origin', 'https://app.example.test', 'Origin', 'https://evil.test']), 'origin'),
    /Malformed request/,
  );
});
