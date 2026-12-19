import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Client, Pool } from 'pg';
import type { Client as MinioClient } from 'minio';
import { test } from 'node:test';
import { loadAuthKeys } from '../src/auth/keys';
import type { AuthConfig, AppConfig } from '../src/config/env';
import { verifyAccessToken } from '../src/auth/jwt';
import { hashRateLimitIdentifier } from '../src/auth/rateLimiter';
import { hashRefreshToken } from '../src/auth/tokens';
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
  const storedObjects = new Map<string, Buffer>();
  const objectStorage = {
    putObject: async (_bucket: string, key: string, data: Buffer) => { storedObjects.set(key, Buffer.from(data)); },
    presignedGetObject: async (_bucket: string, key: string) => 'https://private-storage.example/' + key + '?signature=test',
    removeObject: async (_bucket: string, key: string) => { storedObjects.delete(key); },
  } as unknown as MinioClient;
  const telegramUserId =
    (randomBytes(8).readBigUInt64BE() % 9_000_000_000_000_000_000n + 1n).toString();
  const ipIdentifier = normalizeIpAddress('127.0.0.1');
  const rateLimitBuckets: Buffer[] = [
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.csrfIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.loginIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.refreshIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.logoutIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.jwksIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.analyticsEventIp, ipIdentifier),
    hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.tradesIp, ipIdentifier),
  ];
  let server: ReturnType<typeof createServer> | undefined;
  let ownerConnected = false;
  let keyInserted = false;
  let userId: string | undefined;
  let otherUserId: string | undefined;
  let otherTelegramUserId: string | undefined;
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
    objectStorage: {
      endpoint: 'minio', port: 9000, useSsl: false, region: 'us-east-1',
      accessKey: 'integration-access', secretKey: 'integration-secret',
      bucket: 'diarytrader-private',
    },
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
    server = createServer({ config, db, authKeys, objectStorage });
    await new Promise<void>((resolve, reject) => {
      server?.once('error', reject);
      server?.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = 'http://127.0.0.1:' + address.port;

    const csrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      method: 'POST',
      headers: { Origin: ORIGIN },
    });
    assert.equal(csrfResponse.status, 200);
    assert.equal(csrfResponse.headers.get('cache-control'), 'no-store');
    const anonymousCsrf = await csrfResponse.json() as { csrfToken: string; expiresIn: number };
    assert.match(anonymousCsrf.csrfToken, /^v1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    assert.ok(anonymousCsrf.expiresIn > 0);
    const anonymousSetCookies = setCookies(csrfResponse);
    const anonymousCookies = cookieMap(anonymousSetCookies);
    assert.equal(anonymousCookies.get('dt_csrf'), anonymousCsrf.csrfToken);
    assert.ok(anonymousSetCookies[0]?.includes('Path=/api/v1;'));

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
      csrfToken: string;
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
    assert.equal(login.csrfToken, loginCookies.get('dt_csrf'));
    assert.equal(loginSetCookie.length, 3);
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_refresh='))?.includes('HttpOnly'));
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_refresh_binding='))?.includes('HttpOnly'));
    assert.ok(!loginSetCookie.find((value) => value.startsWith('dt_csrf='))?.includes('HttpOnly'));
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_refresh='))?.includes('Path=/api/v1/auth'));
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_refresh_binding='))?.includes('Path=/api/v1/auth'));
    assert.ok(loginSetCookie.find((value) => value.startsWith('dt_csrf='))?.includes('Path=/api/v1;'));
    assert.ok(loginSetCookie.every((value) => !value.includes('Domain=')));
    assert.ok(loginSetCookie.every((value) => value.includes('SameSite=Lax')));

    const loginClaims = await verifyAccessToken(authKeys, auth, login.accessToken);
    userId = loginClaims.sub;
    sessionId = loginClaims.sid;
    initialRefreshToken = loginCookies.get('dt_refresh');
    const loginCsrf = loginCookies.get('dt_csrf');
    assert.ok(loginCsrf);
    rateLimitBuckets.push(
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.analyticsEventSession, sessionId),
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.tradesSession, sessionId),
    );

    const testJpeg = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0x00, 0xff, 0xd9]).toString('base64');
    const tradeBody = {
      platform: 'Pocket Option', market: 'otc', tradeType: 'binary', asset: 'EUR/USD',
      timeframe: 'M1', expiration: 'S5', direction: 'up', amount: 1.5,
      currency: 'USD', result: 'win', reason: 'integration test',
      openedAt: new Date().toISOString(), entryScreenshot: testJpeg,
    };
    const tradeHeaders = {
      Origin: ORIGIN,
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + login.accessToken,
      Cookie: 'dt_csrf=' + loginCsrf,
      'X-CSRF-Token': loginCsrf,
    };
    const noCsrfHeaders: Record<string, string> = { ...tradeHeaders };
    delete noCsrfHeaders['X-CSRF-Token'];
    const noCsrfTradeResponse = await fetch(baseUrl + '/api/v1/trades', {
      method: 'POST', headers: noCsrfHeaders, body: JSON.stringify(tradeBody),
    });
    assert.equal(noCsrfTradeResponse.status, 403);
    const noOriginHeaders: Record<string, string> = { ...tradeHeaders };
    delete noOriginHeaders.Origin;
    const noOriginTradeResponse = await fetch(baseUrl + '/api/v1/trades', {
      method: 'POST', headers: noOriginHeaders, body: JSON.stringify(tradeBody),
    });
    assert.equal(noOriginTradeResponse.status, 403);
    const invalidTradeResponse = await fetch(baseUrl + '/api/v1/trades', {
      method: 'POST', headers: tradeHeaders, body: JSON.stringify({ ...tradeBody, market: 'forex' }),
    });
    assert.equal(invalidTradeResponse.status, 400);

    const createTradeResponse = await fetch(baseUrl + '/api/v1/trades', {
      method: 'POST', headers: tradeHeaders, body: JSON.stringify({ ...tradeBody, legacyId: 'legacy-import-001' }),
    });
    assert.equal(createTradeResponse.status, 201, await createTradeResponse.clone().text());
    const createdTrade = await createTradeResponse.json() as { id: string; userId: number; asset: string; entryScreenshot?: string };
    assert.match(createdTrade.id, /^[0-9a-f-]{36}$/i);
    assert.equal(createdTrade.userId, Number(telegramUserId));
    assert.equal(createdTrade.asset, 'EUR/USD');
    assert.match(createdTrade.entryScreenshot ?? '', /^https:\/\/private-storage\.example\//);
    assert.equal(storedObjects.size, 1);
    const duplicateLegacyImportResponse = await fetch(baseUrl + '/api/v1/trades', {
      method: 'POST', headers: tradeHeaders,
      body: JSON.stringify({ ...tradeBody, legacyId: 'legacy-import-001' }),
    });
    assert.equal(duplicateLegacyImportResponse.status, 201);
    const duplicateLegacyTrade = await duplicateLegacyImportResponse.json() as { id: string };
    assert.equal(duplicateLegacyTrade.id, createdTrade.id);
    assert.equal(storedObjects.size, 1);

    const spoofedOwnerResponse = await fetch(baseUrl + '/api/v1/trades', {
      method: 'POST', headers: tradeHeaders,
      body: JSON.stringify({ ...tradeBody, userId: 999999 }),
    });
    assert.equal(spoofedOwnerResponse.status, 400);

    const firstTradeListResponse = await fetch(baseUrl + '/api/v1/trades?limit=10', {
      headers: { Authorization: 'Bearer ' + login.accessToken, Cookie: 'dt_csrf=' + loginCsrf },
    });
    assert.equal(firstTradeListResponse.status, 200, await firstTradeListResponse.clone().text());
    const firstTradeList = await firstTradeListResponse.json() as { items: Array<{ id: string }> };
    assert.deepEqual(firstTradeList.items.map((item) => item.id), [createdTrade.id]);

    const isolationTelegramUserId =
      (randomBytes(8).readBigUInt64BE() % 9_000_000_000_000_000_000n + 1n).toString();
    otherTelegramUserId = isolationTelegramUserId;
    const isolationCsrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      method: 'POST', headers: { Origin: ORIGIN },
    });
    assert.equal(isolationCsrfResponse.status, 200);
    const isolationCsrf = await isolationCsrfResponse.json() as { csrfToken: string };
    const isolationAnonymousCookies = cookieMap(setCookies(isolationCsrfResponse));
    const isolationLoginResponse = await fetch(baseUrl + '/api/v1/auth/telegram', {
      method: 'POST',
      headers: {
        Origin: ORIGIN, 'Content-Type': 'application/json',
        Cookie: cookieHeader(isolationAnonymousCookies), 'X-CSRF-Token': isolationCsrf.csrfToken,
      },
      body: JSON.stringify({
        initData: signedInitData(isolationTelegramUserId),
        idempotencyKey: randomBytes(32).toString('base64url'),
        recoverySecret: randomBytes(32).toString('base64url'),
      }),
    });
    assert.equal(isolationLoginResponse.status, 200, await isolationLoginResponse.clone().text());
    const isolationLogin = await isolationLoginResponse.json() as { accessToken: string };
    const isolationClaims = await verifyAccessToken(authKeys, auth, isolationLogin.accessToken);
    otherUserId = isolationClaims.sub;
    const isolationCookies = cookieMap(setCookies(isolationLoginResponse));
    rateLimitBuckets.push(
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.loginIdentity, 'telegram:' + isolationTelegramUserId),
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.tradesSession, isolationClaims.sid),
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.logoutSession, isolationClaims.sid),
    );
    const isolationTradeListResponse = await fetch(baseUrl + '/api/v1/trades', {
      headers: {
        Authorization: 'Bearer ' + isolationLogin.accessToken,
        Cookie: 'dt_csrf=' + isolationCookies.get('dt_csrf'),
      },
    });
    assert.equal(isolationTradeListResponse.status, 200, await isolationTradeListResponse.clone().text());
    const isolationTradeList = await isolationTradeListResponse.json() as { items: unknown[] };
    assert.deepEqual(isolationTradeList.items, []);
    const crossUserReadResponse = await fetch(baseUrl + '/api/v1/trades/' + createdTrade.id, {
      headers: {
        Authorization: 'Bearer ' + isolationLogin.accessToken,
        Cookie: 'dt_csrf=' + isolationCookies.get('dt_csrf'),
      },
    });
    assert.equal(crossUserReadResponse.status, 404);

    const updateTradeResponse = await fetch(baseUrl + '/api/v1/trades/' + createdTrade.id, {
      method: 'PATCH', headers: tradeHeaders,
      body: JSON.stringify({ ...tradeBody, reason: 'updated integration test', entryScreenshot: null, resultScreenshot: testJpeg }),
    });
    assert.equal(updateTradeResponse.status, 200, await updateTradeResponse.clone().text());
    const updatedTrade = await updateTradeResponse.json() as { reason: string };
    assert.equal(updatedTrade.reason, 'updated integration test');
    assert.equal(storedObjects.size, 1);
    const deleteTradeResponse = await fetch(baseUrl + '/api/v1/trades/' + createdTrade.id, {
      method: 'DELETE', headers: tradeHeaders,
    });
    assert.equal(deleteTradeResponse.status, 200, await deleteTradeResponse.clone().text());
    assert.deepEqual(await deleteTradeResponse.json(), { deleted: true });
    assert.equal(storedObjects.size, 0);

    const appOpenedEventId = randomUUID();
    const appOpenedResponse = await fetch(baseUrl + '/api/v1/analytics/events', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + login.accessToken,
        Cookie: 'dt_csrf=' + loginCsrf,
        'X-CSRF-Token': loginCsrf,
      },
      body: JSON.stringify({ eventId: appOpenedEventId, eventType: 'app_opened' }),
    });
    assert.equal(appOpenedResponse.status, 202, await appOpenedResponse.clone().text());
    assert.deepEqual(await appOpenedResponse.json(), { accepted: true });

    const sectionEventId = randomUUID();
    const sectionViewedResponse = await fetch(baseUrl + '/api/v1/analytics/events', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + login.accessToken,
        Cookie: 'dt_csrf=' + loginCsrf,
        'X-CSRF-Token': loginCsrf,
      },
      body: JSON.stringify({ eventId: sectionEventId, eventType: 'section_viewed', sectionKey: 'journal' }),
    });
    assert.equal(sectionViewedResponse.status, 202, await sectionViewedResponse.clone().text());
    assert.deepEqual(await sectionViewedResponse.json(), { accepted: true });

    const duplicateSectionResponse = await fetch(baseUrl + '/api/v1/analytics/events', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + login.accessToken,
        Cookie: 'dt_csrf=' + loginCsrf,
        'X-CSRF-Token': loginCsrf,
      },
      body: JSON.stringify({ eventId: sectionEventId, eventType: 'section_viewed', sectionKey: 'journal' }),
    });
    assert.equal(duplicateSectionResponse.status, 202);
    assert.deepEqual(await duplicateSectionResponse.json(), { accepted: false });

    const invalidAnalyticsResponse = await fetch(baseUrl + '/api/v1/analytics/events', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + login.accessToken,
        Cookie: 'dt_csrf=' + loginCsrf,
        'X-CSRF-Token': loginCsrf,
      },
      body: JSON.stringify({ eventId: randomUUID(), eventType: 'session_started' }),
    });
    assert.equal(invalidAnalyticsResponse.status, 400);

    const injectedTimestampResponse = await fetch(baseUrl + '/api/v1/analytics/events', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + login.accessToken,
        Cookie: 'dt_csrf=' + loginCsrf,
        'X-CSRF-Token': loginCsrf,
      },
      body: JSON.stringify({ eventId: randomUUID(), eventType: 'app_opened', occurredAt: new Date().toISOString() }),
    });
    assert.equal(injectedTimestampResponse.status, 400);

    const storedProductEvents = await owner.query<{ event_type: string; section_key: string | null; occurred_at: Date; schema_version: number }>(
      'SELECT event_type, section_key, occurred_at, schema_version FROM app.product_events WHERE actor_user_id = $1::uuid ORDER BY event_type, section_key NULLS FIRST',
      [userId],
    );
    assert.deepEqual(storedProductEvents.rows.map(({ event_type, section_key }) => ({ event_type, section_key })), [
      { event_type: 'app_opened', section_key: null },
      { event_type: 'section_viewed', section_key: 'journal' },
      { event_type: 'session_started', section_key: null },
    ]);
    assert.ok(storedProductEvents.rows.every((row) => row.occurred_at instanceof Date && row.schema_version === 1));
    await assert.rejects(
      pool.query('SELECT event_id FROM app.product_events LIMIT 1'),
      (error: unknown) => (error as { code?: string }).code === '42501',
    );
    const eventPermissions = await owner.query<{ event_id_insert: boolean; occurred_at_insert: boolean; schema_version_insert: boolean; api_can_select: boolean; api_can_cleanup: boolean; maintenance_can_cleanup: boolean; maintenance_can_delete: boolean }>(
      "SELECT " +
      "has_column_privilege('app_api', 'app.product_events', 'event_id', 'INSERT') AS event_id_insert, " +
      "has_column_privilege('app_api', 'app.product_events', 'occurred_at', 'INSERT') AS occurred_at_insert, " +
      "has_column_privilege('app_api', 'app.product_events', 'schema_version', 'INSERT') AS schema_version_insert, " +
      "has_table_privilege('app_api', 'app.product_events', 'SELECT') AS api_can_select, " +
      "has_function_privilege('app_api', 'app.cleanup_expired_product_events(integer)', 'EXECUTE') AS api_can_cleanup, " +
      "has_function_privilege('app_maintenance', 'app.cleanup_expired_product_events(integer)', 'EXECUTE') AS maintenance_can_cleanup, " +
      "has_table_privilege('app_maintenance', 'app.product_events', 'DELETE') AS maintenance_can_delete",
    );
    assert.deepEqual(eventPermissions.rows[0], {
      event_id_insert: true,
      occurred_at_insert: false,
      schema_version_insert: false,
      api_can_select: false,
      api_can_cleanup: false,
      maintenance_can_cleanup: true,
      maintenance_can_delete: false,
    });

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
    assert.ok(sessionCsrfSetCookies[0]?.includes('Path=/api/v1;'));
    applySetCookies(recoveredCookies, sessionCsrfSetCookies);

    const staleRefreshCookies = new Map(recoveredCookies);
    const concurrentRefreshHeaders = {
      Origin: ORIGIN,
      Cookie: cookieHeader(staleRefreshCookies),
      'X-CSRF-Token': sessionCsrf.csrfToken,
      'X-Request-Id': randomUUID(),
    };
    const concurrentRefreshResponses = await Promise.all([
      fetch(baseUrl + '/api/v1/auth/refresh', {
        method: 'POST',
        headers: concurrentRefreshHeaders,
      }),
      fetch(baseUrl + '/api/v1/auth/refresh', {
        method: 'POST',
        headers: concurrentRefreshHeaders,
      }),
    ]);
    const concurrentRefreshBodies = await Promise.all(concurrentRefreshResponses.map(async (response) => ({
      status: response.status,
      body: await response.json() as {
        accessToken?: string;
        tokenType?: string;
        expiresIn?: number;
        rotated?: boolean;
        csrfToken?: string;
      },
      cookies: cookieMap(setCookies(response)),
    })));
    assert.deepEqual(concurrentRefreshBodies.map((result) => result.status), [200, 200]);
    assert.ok(concurrentRefreshBodies.some((result) => result.body.rotated === true));
    assert.ok(concurrentRefreshBodies.some((result) => result.body.rotated === false));
    assert.ok(concurrentRefreshBodies.every((result) => result.body.tokenType === 'Bearer'));
    assert.ok(concurrentRefreshBodies.every((result) => result.body.expiresIn === 300));
    assert.ok(concurrentRefreshBodies.every((result) => result.body.csrfToken === recoveredCookies.get('dt_csrf')));
    const concurrentRefreshTokens = concurrentRefreshBodies.map((result) => result.cookies.get('dt_refresh'));
    assert.ok(concurrentRefreshTokens[0]);
    assert.equal(concurrentRefreshTokens[0], concurrentRefreshTokens[1]);
    assert.equal(concurrentRefreshBodies[0]?.cookies.get('dt_refresh_binding'), staleRefreshCookies.get('dt_refresh_binding'));
    assert.equal(concurrentRefreshBodies[1]?.cookies.get('dt_refresh_binding'), staleRefreshCookies.get('dt_refresh_binding'));
    const firstConcurrentRefresh = concurrentRefreshBodies[0];
    if (firstConcurrentRefresh === undefined || firstConcurrentRefresh.body.accessToken === undefined) {
      throw new Error('Concurrent refresh returned no access token');
    }
    applySetCookies(recoveredCookies, setCookies(concurrentRefreshResponses[0] as Response));
    const refreshClaims = await verifyAccessToken(authKeys, auth, firstConcurrentRefresh.body.accessToken);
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
        Authorization: 'Bearer ' + firstConcurrentRefresh.body.accessToken,
        Cookie: cookieHeader(recoveredCookies),
        'X-CSRF-Token': recoveredCookies.get('dt_csrf') as string,
      },
    });
    assert.equal(logoutResponse.status, 200, await logoutResponse.clone().text());
    assert.deepEqual(await logoutResponse.json(), { status: 'ok' });
    const cleared = setCookies(logoutResponse);
    assert.equal(cleared.length, 3);
    assert.ok(cleared.every((value) => value.includes('Max-Age=0')));

    // A revoked browser session must be cleared and receive a fresh anonymous
    // CSRF proof so the next Telegram login can start cleanly.
    const staleCsrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      method: 'POST',
      headers: { Origin: ORIGIN, Cookie: cookieHeader(recoveredCookies) },
    });
    assert.equal(staleCsrfResponse.status, 200, await staleCsrfResponse.clone().text());
    const staleCsrf = await staleCsrfResponse.json() as { csrfToken: string };
    const staleCsrfCookies = setCookies(staleCsrfResponse);
    assert.equal(staleCsrfCookies.length, 4);
    assert.ok(staleCsrfCookies.filter((value) => value.startsWith('dt_refresh=') || value.startsWith('dt_refresh_binding='))
      .every((value) => value.includes('Max-Age=0')));
    assert.equal(cookieMap(staleCsrfCookies).get('dt_csrf'), staleCsrf.csrfToken);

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

    const secondInitialRefreshToken = secondCookies.get('dt_refresh');
    const secondInitialBinding = secondCookies.get('dt_refresh_binding');
    const secondInitialCsrf = secondCookies.get('dt_csrf');
    assert.ok(secondInitialRefreshToken);
    assert.ok(secondInitialBinding);
    assert.ok(secondInitialCsrf);
    rateLimitBuckets.push(
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.refreshCredential, secondInitialRefreshToken),
    );

    const secondRefreshResponse = await fetch(baseUrl + '/api/v1/auth/refresh', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Cookie: cookieHeader(secondCookies),
        'X-CSRF-Token': secondInitialCsrf,
      },
    });
    assert.equal(secondRefreshResponse.status, 200, await secondRefreshResponse.clone().text());
    const secondRefresh = await secondRefreshResponse.json() as { rotated: boolean };
    assert.equal(secondRefresh.rotated, true);

    await owner.query(
      "UPDATE app.refresh_tokens SET rotated_at = clock_timestamp() - interval '16 seconds', " +
      "retry_until = clock_timestamp() - interval '1 second' " +
      'WHERE token_hash = $1',
      [hashRefreshToken(secondInitialRefreshToken)],
    );
    const replayResponse = await fetch(baseUrl + '/api/v1/auth/refresh', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Cookie: cookieHeader(new Map([
          ['dt_refresh', secondInitialRefreshToken],
          ['dt_refresh_binding', secondInitialBinding],
          ['dt_csrf', secondInitialCsrf],
        ])),
        'X-CSRF-Token': secondInitialCsrf,
      },
    });
    assert.equal(replayResponse.status, 401, await replayResponse.clone().text());
    const replaySession = await owner.query<{ status: string; refresh_binding_hash: Buffer | null; csrf_nonce: Buffer | null }>(
      'SELECT status, refresh_binding_hash, csrf_nonce FROM app.sessions WHERE id = $1::uuid',
      [secondClaims.sid],
    );
    assert.equal(replaySession.rows[0]?.status, 'revoked');
    assert.equal(replaySession.rows[0]?.refresh_binding_hash, null);
    assert.equal(replaySession.rows[0]?.csrf_nonce, null);

    const thirdCsrfResponse = await fetch(baseUrl + '/api/v1/auth/csrf', {
      headers: { Origin: ORIGIN },
    });
    assert.equal(thirdCsrfResponse.status, 200);
    const thirdAnonymousCsrf = await thirdCsrfResponse.json() as { csrfToken: string };
    const thirdAnonymousCookies = cookieMap(setCookies(thirdCsrfResponse));
    const thirdLoginResponse = await fetch(baseUrl + '/api/v1/auth/telegram', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
        Cookie: cookieHeader(thirdAnonymousCookies),
        'X-CSRF-Token': thirdAnonymousCsrf.csrfToken,
      },
      body: JSON.stringify({
        initData: signedInitData(telegramUserId),
        idempotencyKey: randomBytes(32).toString('base64url'),
        recoverySecret: randomBytes(32).toString('base64url'),
      }),
    });
    assert.equal(thirdLoginResponse.status, 200, await thirdLoginResponse.clone().text());
    const thirdLogin = await thirdLoginResponse.json() as { accessToken: string };
    const thirdCookies = cookieMap(setCookies(thirdLoginResponse));
    const thirdClaims = await verifyAccessToken(authKeys, auth, thirdLogin.accessToken);
    assert.equal(thirdClaims.sub, userId);
    assert.notEqual(thirdClaims.sid, secondClaims.sid);
    rateLimitBuckets.push(
      hashRateLimitIdentifier(authKeys.rateLimitHmacKey, RATE_LIMIT_POLICIES.logoutSession, thirdClaims.sid),
    );

    const fallbackLogoutResponse = await fetch(baseUrl + '/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Authorization: 'Bearer deliberately-invalid-or-expired-token',
        Cookie: cookieHeader(thirdCookies),
        'X-CSRF-Token': thirdCookies.get('dt_csrf') as string,
      },
    });
    assert.equal(fallbackLogoutResponse.status, 200, await fallbackLogoutResponse.clone().text());
    assert.deepEqual(await fallbackLogoutResponse.json(), { status: 'ok' });
    const fallbackSession = await owner.query<{ status: string }>(
      'SELECT status FROM app.sessions WHERE id = $1::uuid',
      [thirdClaims.sid],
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
        await owner.query('DELETE FROM app.product_events WHERE actor_user_id = $1::uuid', [userId]).catch(() => undefined);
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
      if (otherUserId !== undefined) {
        await owner.query('DELETE FROM app.product_events WHERE actor_user_id = $1::uuid', [otherUserId]).catch(() => undefined);
        await owner.query(
          'DELETE FROM app.auth_audit_events WHERE actor_user_id = $1::uuid OR session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)',
          [otherUserId],
        ).catch(() => undefined);
        await owner.query(
          'DELETE FROM app.auth_initdata_replays WHERE user_id = $1::uuid OR session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)',
          [otherUserId],
        ).catch(() => undefined);
        await owner.query(
          'DELETE FROM app.refresh_tokens WHERE session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)',
          [otherUserId],
        ).catch(() => undefined);
        await owner.query('DELETE FROM app.sessions WHERE user_id = $1::uuid', [otherUserId]).catch(() => undefined);
        await owner.query('DELETE FROM app_private.users WHERE id = $1::uuid', [otherUserId]).catch(() => undefined);
      } else if (otherTelegramUserId !== undefined) {
        const discoveredOther = await owner.query<{ id: string }>(
          'SELECT id::text FROM app_private.users WHERE telegram_user_id = $1::bigint',
          [otherTelegramUserId],
        ).catch(() => ({ rows: [] as Array<{ id: string }> }));
        if (discoveredOther.rows[0] !== undefined) {
          const discoveredId = discoveredOther.rows[0].id;
          await owner.query('DELETE FROM app.product_events WHERE actor_user_id = $1::uuid', [discoveredId]).catch(() => undefined);
          await owner.query('DELETE FROM app.auth_audit_events WHERE actor_user_id = $1::uuid', [discoveredId]).catch(() => undefined);
          await owner.query('DELETE FROM app.auth_initdata_replays WHERE user_id = $1::uuid', [discoveredId]).catch(() => undefined);
          await owner.query('DELETE FROM app.refresh_tokens WHERE session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)', [discoveredId]).catch(() => undefined);
          await owner.query('DELETE FROM app.sessions WHERE user_id = $1::uuid', [discoveredId]).catch(() => undefined);
          await owner.query('DELETE FROM app_private.users WHERE id = $1::uuid', [discoveredId]).catch(() => undefined);
        }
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
