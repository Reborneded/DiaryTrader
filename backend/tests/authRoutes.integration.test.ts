import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client, Pool } from 'pg';
import { test } from 'node:test';
import { loadAuthKeys } from '../src/auth/keys';
import type { AuthConfig, AppConfig } from '../src/config/env';
import { verifyAccessToken } from '../src/auth/jwt';
import { hashRateLimitIdentifier } from '../src/auth/rateLimiter';
import { RATE_LIMIT_POLICIES } from '../src/http/rateLimitPolicies';
import { normalizeIpAddress } from '../src/lib/clientAddress';
import { createServer } from '../src/http/server';

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDatabaseUrl = process.env.TEST_MIGRATIONS_DATABASE_URL;
const enabled =
  process.env.RUN_POSTGRES_SECURITY_TESTS === '1' &&
  databaseUrl !== undefined &&
  migrationsDatabaseUrl !== undefined;

const BOT_TOKEN = 'diarytrader-http-integration-test-bot-token';
const ORIGIN = 'https://app.example.test';

function signedInitData(telegramUserId: string): string {
  const fields: Array<readonly [string, string]> = [
    ['auth_date', String(Math.floor(Date.now() / 1000))],
    ['query_id', randomUUID()],
    ['user', JSON.stringify({ id: telegramUserId, first_name: 'Integration' })],
  ];
  const dataCheckString = fields
    .map(([key, value]) => key + '=' + value)
    .sort()
    .join('\n');
  const secretKey = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return [...fields, ['hash', hash] as const]
    .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value))
    .join('&');
}

function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const combined = response.headers.get('set-cookie');
  if (combined === null) return [];
  return combined.split(/,\s*(?=dt_(?:refresh_binding|refresh|csrf)=)/);
}

function cookieMap(setCookieHeaders: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const header of setCookieHeaders) {
    const pair = header.split(';', 1)[0] ?? '';
    const separator = pair.indexOf('=');
    assert.ok(separator > 0);
    result.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  return result;
}

function cookieHeader(cookies: ReadonlyMap<string, string>): string {
  return [...cookies.entries()].map(([name, value]) => name + '=' + value).join('; ');
}

function applySetCookies(target: Map<string, string>, headers: readonly string[]): void {
  for (const header of headers) {
    const pair = header.split(';', 1)[0] ?? '';
    const separator = pair.indexOf('=');
    assert.ok(separator > 0);
    target.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
}

function authConfig(): AuthConfig {
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const base64Key = (): string => randomBytes(32).toString('base64');
  return {
    botToken: BOT_TOKEN,
    jwtIssuer: 'diarytrader-http-test',
    jwtAudience: 'diarytrader-http-api-test',
    jwtKeys: [{
      kid: 'http-test-active',
      privateKeyPem: pair.privateKey,
      publicKeyPem: pair.publicKey,
    }],
    jwtActiveKid: 'http-test-active',
    refreshSuccessorKeys: [{ kid: 'http-test-successor', keyBase64: base64Key() }],
    loginEscrowKeys: [{ kid: 'http-test-escrow', keyBase64: base64Key() }],
    initDataFingerprintKeyBase64: base64Key(),
    csrfSigningKeyId: 'http-test-csrf',
    csrfSigningKeyBase64: base64Key(),
    rateLimitHmacKeyBase64: base64Key(),
    trustedProxyCidrs: [],
    probeKeyBase64: base64Key(),
    rlsContextKeyId: 'http-test-rls-' + randomUUID().replace(/-/g, ''),
    rlsContextKeyBase64: base64Key(),
    cookieSameSite: 'lax',
    allowedOrigins: [ORIGIN],
  };
}

test('HTTP auth routes complete CSRF, Telegram login/recovery, refresh, JWKS and logout against PostgreSQL', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const auth = authConfig();
  const authKeys = await loadAuthKeys(auth);
  const telegramUserId =
    (randomBytes(8).readBigUInt64BE() % 9_000_000_000_000_000_000n + 1n).toString();
  const ipIdentifier = normalizeIpAddress('127.0.0.1');
  const rateLimitBuckets: Buffer[] = [
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.csrfIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.loginIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.refreshIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.logoutIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.jwksIp, ipIdentifier),
  ];
  let server: ReturnType<typeof createServer> | undefined;
  let ownerConnected = false;
  let keyInserted = false;
  let userId: string | undefined;
  let sessionId: string | undefined;
  let initialRefreshToken: string | undefined;

  const config: AppConfig = {
    nodeEnv: 'test',
    port: 0,
    logLevel: 'error',
    databaseUrl: databaseUrl as string,
    migrationsDatabaseUrl,
    dbPoolMax: 5,
    auth,
  };

  try {
    await owner.connect();
    ownerConnected = true;
    await owner.query(
      'INSERT INTO app_private.rls_context_keys (key_id, secret) VALUES ($1, $2)',
      [authKeys.rlsContextKey.keyId, authKeys.rlsContextKey.secret],
    );
    keyInserted = true;

    const db = {
      pool,
      ping: async () => {
        await pool.query('SELECT 1');
        return true;
      },
      close: async () => pool.end(),
    };
    server = createServer({ config, db, authKeys });
    await new Promise<void>((resolve, reject) => {
      server?.once('error', reject);
      server?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = 'http://127.0.0.1:' + address.port;

    const csrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      headers: { Origin: ORIGIN },
    });
    assert.equal(csrfResponse.status, 200);
    assert.equal(csrfResponse.headers.get('cache-control'), 'no-store');
    const anonymousCsrf = await csrfResponse.json() as { csrfToken: string; expiresIn: number };
    assert.match(anonymousCsrf.csrfToken, /^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    assert.ok(anonymousCsrf.expiresIn > 0);
    const anonymousCookies = cookieMap(setCookies(csrfResponse));
    assert.equal(anonymousCookies.get('dt_csrf'), anonymousCsrf.csrfToken);

    const idempotencyKey = randomBytes(32).toString('base64url');
    const recoverySecret = randomBytes(32).toString('base64url');
    const initData = signedInitData(telegramUserId);
    const loginResponse = await fetch(baseUrl + '/api/v1/auth/telegram', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Cookie: cookieHeader(anonymousCookies),
        'X-CSRF-Token': anonymousCsrf.csrfToken,
      },
      body: JSON.stringify({ initData, idempotencyKey, recoverySecret }),
    });
    assert.equal(loginResponse.status, 200, await loginResponse.clone().text());
    const login = await loginResponse.json() as {
      accessToken: string;
      tokenType: string;
      expiresIn: number;
      recovered: boolean;
    };
    assert.equal(login.tokenType, 'Bearer');
    assert.equal(login.expiresIn, 300);
    assert.equal(login.recovered, false);
    const loginSetCookie = setCookies(loginResponse);
    const loginCookies = cookieMap(loginSetCookie);
    assert.ok(loginCookies.has('dt_refresh'));
    assert.ok(loginCookies.has('dt_refresh_binding'));
    assert.ok(loginCookies.has('dt_csrf'));
    assert.ok(loginCookies.get('dt_csrf'));
    assert.equal(loginSetCookie.length, 3);
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_refresh='))?.includes('HttpOnly'));
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_refresh_binding='))?.includes('HttpOnly'));
    assert.ok(!loginSetCookie.find((value) => value.startsWith('dt_csrf='))?.includes('HttpOnly'));
    assert.ok(loginSetCookie.every((value) => !value.includes('Domain=')));
    assert.ok(loginSetCookie.every((value) => value.includes('SameSite=Lax')));

    const loginClaims = await verifyAccessToken(authKeys, auth, login.accessToken);
    userId = loginClaims.sub;
    sessionId = loginClaims.sid;
    initialRefreshToken = loginCookies.get('dt_refresh');
    rateLimitBuckets.push(
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.loginIdentity, 'telegram:' + telegramUserId),
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.refreshCredential, initialRefreshToken as string),
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.logoutSession, sessionId),
    );

    const recoveryResponse = await fetch(baseUrl + '/api/v1/auth/telegram', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Cookie: cookieHeader(anonymousCookies),
        'X-CSRF-Token': anonymousCsrf.csrfToken,
      },
      body: JSON.stringify({ initData, idempotencyKey, recoverySecret }),
    });
    assert.equal(recoveryResponse.status, 200, await recoveryResponse.clone().text());
    const recovery = await recoveryResponse.json() as { accessToken: string; recovered: boolean };
    assert.equal(recovery.recovered, true);
    const recoveredCookies = cookieMap(setCookies(recoveryResponse));
    assert.equal(recoveredCookies.get('dt_refresh'), initialRefreshToken);
    assert.equal(recoveredCookies.get('dt_refresh_binding'), loginCookies.get('dt_refresh_binding'));

    const sessionCsrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      headers: { Origin: ORIGIN, Cookie: cookieHeader(recoveredCookies) },
    });
    assert.equal(sessionCsrfResponse.status, 200, await sessionCsrfResponse.clone().text());
    const sessionCsrf = await sessionCsrfResponse.json() as { csrfToken: string };
    assert.equal(sessionCsrf.csrfToken, recoveredCookies.get('dt_csrf'));
    const sessionCsrfSetCookies = setCookies(sessionCsrfResponse);
    assert.equal(sessionCsrfSetCookies.length, 1);
    assert.ok(sessionCsrfSetCookies[0]?.startsWith('dt_csrf='));
    applySetCookies(recoveredCookies, sessionCsrfSetCookies);

    const refreshResponse = await fetch(baseUrl + '/api/v1/auth/refresh', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Cookie: cookieHeader(recoveredCookies),
        'X-CSRF-Token': sessionCsrf.csrfToken,
      },
    });
    assert.equal(refreshResponse.status, 200, await refreshResponse.clone().text());
    const refresh = await refreshResponse.json() as {
      accessToken: string;
      tokenType: string;
      expiresIn: number;
      rotated: boolean;
    };
    assert.equal(refresh.tokenType, 'Bearer');
    assert.equal(refresh.expiresIn, 300);
    assert.equal(refresh.rotated, true);
    applySetCookies(recoveredCookies, setCookies(refreshResponse));
    const refreshClaims = await verifyAccessToken(authKeys, auth, refresh.accessToken);
    assert.equal(refreshClaims.sub, userId);
    assert.equal(refreshClaims.sid, sessionId);

    const jwksResponse = await fetch(baseUrl + '/api/v1/auth/jwks');
    assert.equal(jwksResponse.status, 200);
    const jwks = await jwksResponse.json() as { keys: Array<Record<string, unknown>> };
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0]?.kid, 'http-test-active');
    assert.ok(!('d' in (jwks.keys[0] ?? {})));

    const logoutResponse = await fetch(baseUrl + '/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: 'Bearer ' + refresh.accessToken,
        Cookie: cookieHeader(recoveredCookies),
        'X-CSRF-Token': recoveredCookies.get('dt_csrf') as string,
      },
    });
    assert.equal(logoutResponse.status, 200, await logoutResponse.clone().text());
    assert.deepEqual(await logoutResponse.json(), { status: 'ok' });
    const cleared = setCookies(logoutResponse);
    assert.equal(cleared.length, 3);
    assert.ok(cleared.every((value) => value.includes('Max-Age=0')));

    const storedSession = await owner.query<{ status: string; revoked_at: Date | null }>(
      'SELECT status, revoked_at FROM app.sessions WHERE id = $1::uuid',
      [sessionId],
    );
    assert.equal(storedSession.rowCount, 1);
    assert.equal(storedSession.rows[0]?.status, 'revoked');
    assert.ok(storedSession.rows[0]?.revoked_at instanceof Date);

    const secondCsrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      headers: { Origin: ORIGIN },
    });
    assert.equal(secondCsrfResponse.status, 200);
    const secondAnonymousCsrf = await secondCsrfResponse.json() as { csrfToken: string };
    const secondAnonymousCookies = cookieMap(setCookies(secondCsrfResponse));
    const secondLoginResponse = await fetch(baseUrl + '/api/v1/auth/telegram', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Cookie: cookieHeader(secondAnonymousCookies),
        'X-CSRF-Token': secondAnonymousCsrf.csrfToken,
      },
      body: JSON.stringify({
        initData: signedInitData(telegramUserId),
        idempotencyKey: randomBytes(32).toString('base64url'),
        recoverySecret: randomBytes(32).toString('base64url'),
      }),
    });
    assert.equal(secondLoginResponse.status, 200, await secondLoginResponse.clone().text());
    const secondLogin = await secondLoginResponse.json() as { accessToken: string };
    const secondCookies = cookieMap(setCookies(secondLoginResponse));
    const secondClaims = await verifyAccessToken(authKeys, auth, secondLogin.accessToken);
    assert.equal(secondClaims.sub, userId);
    assert.notEqual(secondClaims.sid, sessionId);
    rateLimitBuckets.push(
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.logoutSession, secondClaims.sid),
    );

    const fallbackLogoutResponse = await fetch(baseUrl + '/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: 'Bearer deliberately-invalid-or-expired-token',
        Cookie: cookieHeader(secondCookies),
        'X-CSRF-Token': secondCookies.get('dt_csrf') as string,
      },
    });
    assert.equal(fallbackLogoutResponse.status, 200, await fallbackLogoutResponse.clone().text());
    assert.deepEqual(await fallbackLogoutResponse.json(), { status: 'ok' });
    const fallbackSession = await owner.query<{ status: string }>(
      'SELECT status FROM app.sessions WHERE id = $1::uuid',
      [secondClaims.sid],
    );
    assert.equal(fallbackSession.rows[0]?.status, 'revoked');

  } catch (error) {
    const failure = error as { message?: string; code?: string; detail?: string };
    process.stderr.write('HTTP auth integration failure: ' + JSON.stringify({
      message: failure.message,
      code: failure.code,
      detail: failure.detail,
    }) + '\n');
    throw error;
  } finally {
    if (server !== undefined) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    if (ownerConnected) {
      if (userId === undefined) {
        const discovered = await owner.query<{ id: string }>(
          'SELECT id::text FROM app_private.users WHERE telegram_user_id = $1::bigint',
          [telegramUserId],
        ).catch(() => ({ rows: [] as Array<{ id: string }> }));
        userId = discovered.rows[0]?.id;
      }
      if (userId !== undefined) {
        await owner.query(
          'DELETE FROM app.auth_audit_events WHERE actor_user_id = $1::uuid OR session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)',
          [userId],
        ).catch(() => undefined);
        await owner.query(
          'DELETE FROM app.auth_initdata_replays WHERE user_id = $1::uuid OR session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)',
          [userId],
        ).catch(() => undefined);
        await owner.query(
          'DELETE FROM app.refresh_tokens WHERE session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)',
          [userId],
        ).catch(() => undefined);
        await owner.query('DELETE FROM app.sessions WHERE user_id = $1::uuid', [userId]).catch(() => undefined);
        await owner.query('DELETE FROM app_private.users WHERE id = $1::uuid', [userId]).catch(() => undefined);
      }
      if (rateLimitBuckets.length > 0) {
        await owner.query(
          'DELETE FROM app_rate_limit.counters WHERE bucket_hash = ANY($1::bytea[])',
          [rateLimitBuckets],
        ).catch(() => undefined);
      }
      if (keyInserted) {
        await owner.query(
          'DELETE FROM app_private.rls_context_keys WHERE key_id = $1',
          [authKeys.rlsContextKey.keyId],
        ).catch(() => undefined);
      }
      await owner.end();
    }
    await pool.end();
  }
});
