import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAuthConfigured, assertObjectStorageConfigured, ConfigError, loadConfig } from '../src/config/env';

function authEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://app_api:unused@localhost:5432/diarytrader',
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    JWT_KEYS: JSON.stringify([
      {
        kid: 'active',
        privateKeyPem: 'active-private-placeholder',
        publicKeyPem: 'active-public-placeholder',
      },
      {
        kid: 'verify-only',
        publicKeyPem: 'verify-only-public-placeholder',
      },
    ]),
    JWT_ACTIVE_KID: 'active',
    REFRESH_SUCCESSOR_KEYS: JSON.stringify([
      { kid: 'successor', keyBase64: Buffer.alloc(32, 1).toString('base64') },
    ]),
    LOGIN_ESCROW_KEYS: JSON.stringify([
      { kid: 'escrow', keyBase64: Buffer.alloc(32, 4).toString('base64') },
    ]),
    INITDATA_FINGERPRINT_KEY_BASE64: Buffer.alloc(32, 5).toString('base64'),
    CSRF_SIGNING_KEY_ID: 'csrf-v1',
    CSRF_SIGNING_KEY_BASE64: Buffer.alloc(32, 6).toString('base64'),
    RATE_LIMIT_HMAC_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
    AUTH_COOKIE_SAME_SITE: 'lax',
    PROBE_COOKIE_KEY_BASE64: Buffer.alloc(32, 2).toString('base64'),
    RLS_CONTEXT_HMAC_KEY_ID: 'rls-v1',
    RLS_CONTEXT_HMAC_KEY_BASE64: Buffer.alloc(32, 3).toString('base64'),
    ALLOWED_ORIGINS: 'https://example.test',
    ...overrides,
  };
}

test('loadConfig applies defaults for optional values', () => {
  const config = loadConfig({
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  });

  assert.equal(config.nodeEnv, 'development');
  assert.equal(config.logLevel, 'info');
  assert.equal(config.port, 3001);
  assert.equal(config.dbPoolMax, 10);
  assert.equal(config.databaseUrl, 'postgres://user:pass@localhost:5432/db');
});

test('assertAuthConfigured rejects missing production authentication configuration', () => {
  const config = loadConfig({
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  });

  assert.equal(config.auth, undefined);
  assert.throws(() => assertAuthConfigured(config), ConfigError);
});

test('assertAuthConfigured returns complete production auth configuration', () => {
  const config = loadConfig(authEnvironment());

  assert.ok(config.auth);
  assert.equal(assertAuthConfigured(config), config.auth);
});

test('loadConfig permits a public-only non-active JWT verification key', () => {
  const config = loadConfig(authEnvironment());

  assert.equal(config.auth?.jwtKeys[1]?.kid, 'verify-only');
  assert.equal(config.auth?.jwtKeys[1]?.privateKeyPem, undefined);
});

test('loadConfig rejects an active JWT key without a private key', () => {
  assert.throws(
    () =>
      loadConfig(
        authEnvironment({
          JWT_KEYS: JSON.stringify([
            { kid: 'active', publicKeyPem: 'active-public-placeholder' },
          ]),
        }),
      ),
    /active JWT key must contain a non-empty "privateKeyPem"/,
  );
});

test('loadConfig rejects a JWT key without a public key', () => {
  assert.throws(
    () =>
      loadConfig(
        authEnvironment({
          JWT_KEYS: JSON.stringify([
            { kid: 'active', privateKeyPem: 'active-private-placeholder' },
          ]),
        }),
      ),
    /Each JWT key must contain non-empty "kid" and "publicKeyPem"/,
  );
});

test('loadConfig rejects a malformed RLS context HMAC key', () => {
  assert.throws(
    () => loadConfig(authEnvironment({ RLS_CONTEXT_HMAC_KEY_BASE64: 'invalid' })),
    /RLS_CONTEXT_HMAC_KEY_BASE64 must be a base64-encoded 32-byte key/,
  );
});

test('loadConfig rejects an invalid RLS context key id', () => {
  assert.throws(
    () => loadConfig(authEnvironment({ RLS_CONTEXT_HMAC_KEY_ID: 'invalid|kid' })),
    /RLS_CONTEXT_HMAC_KEY_ID has an invalid format/,
  );
});

test('loadConfig reads and validates provided values', () => {
  const config = loadConfig({
    NODE_ENV: 'production',
    LOG_LEVEL: 'warn',
    PORT: '8080',
    DB_POOL_MAX: '25',
    DATABASE_URL: 'postgresql://user:pass@db:5432/diarytrader',
  });

  assert.equal(config.nodeEnv, 'production');
  assert.equal(config.logLevel, 'warn');
  assert.equal(config.port, 8080);
  assert.equal(config.dbPoolMax, 25);
});

test('loadConfig throws when DATABASE_URL is missing', () => {
  assert.throws(() => loadConfig({}), (error: unknown) => {
    assert.ok(error instanceof ConfigError);
    assert.match((error as Error).message, /DATABASE_URL is required/);
    return true;
  });
});

test('loadConfig throws on an invalid DATABASE_URL scheme', () => {
  assert.throws(
    () => loadConfig({ DATABASE_URL: 'mysql://localhost/db' }),
    /DATABASE_URL must start with/,
  );
});

test('loadConfig throws on an out-of-range PORT', () => {
  assert.throws(
    () => loadConfig({ DATABASE_URL: 'postgres://h/db', PORT: '70000' }),
    /PORT must be an integer between 1 and 65535/,
  );
});

test('loadConfig throws on an invalid NODE_ENV', () => {
  assert.throws(
    () => loadConfig({ DATABASE_URL: 'postgres://h/db', NODE_ENV: 'staging' }),
    /NODE_ENV must be one of/,
  );
});

test('loadConfig aggregates multiple problems in a single error', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'staging', PORT: 'abc' }), (error: unknown) => {
    const message = (error as Error).message;
    assert.match(message, /NODE_ENV must be one of/);
    assert.match(message, /PORT must be an integer/);
    assert.match(message, /DATABASE_URL is required/);
    return true;
  });
});

test('loadConfig accepts optional migration and admin URLs', () => {
  const config = loadConfig({
    DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
    MIGRATIONS_DATABASE_URL: 'postgres://app_owner:pw@localhost:5432/db',
    ADMIN_DATABASE_URL: 'postgres://postgres:pw@localhost:5432/db',
  });

  assert.equal(config.migrationsDatabaseUrl, 'postgres://app_owner:pw@localhost:5432/db');
  assert.equal(config.adminDatabaseUrl, 'postgres://postgres:pw@localhost:5432/db');
});

test('loadConfig rejects a migration URL equal to the runtime URL', () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: 'postgres://x@localhost/db',
        MIGRATIONS_DATABASE_URL: 'postgres://x@localhost/db',
      }),
    /MIGRATIONS_DATABASE_URL must differ from DATABASE_URL/,
  );
});

test('loadConfig rejects an admin URL equal to the runtime URL', () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: 'postgres://x@localhost/db',
        ADMIN_DATABASE_URL: 'postgres://x@localhost/db',
      }),
    /ADMIN_DATABASE_URL must differ from DATABASE_URL/,
  );
});

test('loadConfig rejects an invalid migration URL scheme', () => {
  assert.throws(
    () =>
      loadConfig({
        DATABASE_URL: 'postgres://x@localhost/db',
        MIGRATIONS_DATABASE_URL: 'mysql://x@localhost/db',
      }),
    /MIGRATIONS_DATABASE_URL must start with/,
  );
});

test('rejects a malformed login escrow key list', () => {
  assert.throws(() => loadConfig(authEnvironment({ LOGIN_ESCROW_KEYS: 'not-json' })), /LOGIN_ESCROW_KEYS must be valid JSON/);
});

test('rejects a malformed initData fingerprint key', () => {
  assert.throws(() => loadConfig(authEnvironment({ INITDATA_FINGERPRINT_KEY_BASE64: 'invalid' })), /INITDATA_FINGERPRINT_KEY_BASE64 must be a base64-encoded 32-byte key/);
});

test('rejects a malformed rate-limit HMAC key', () => {
  assert.throws(
    () => loadConfig(authEnvironment({ RATE_LIMIT_HMAC_KEY_BASE64: 'invalid' })),
    /RATE_LIMIT_HMAC_KEY_BASE64 must be a base64-encoded 32-byte key/,
  );
});

test('rejects invalid trusted proxy CIDRs', () => {
  assert.throws(
    () => loadConfig(authEnvironment({ TRUSTED_PROXY_CIDRS: '127.0.0.1/99' })),
    /TRUSTED_PROXY_CIDRS must contain valid IPv4\/IPv6 CIDR ranges/,
  );
});

test('rejects empty entries in trusted proxy CIDR lists', () => {
  assert.throws(
    () => loadConfig(authEnvironment({ TRUSTED_PROXY_CIDRS: '127.0.0.1/32,,::1/128' })),
    /TRUSTED_PROXY_CIDRS must not contain empty entries/,
  );
});

test('trusted proxy CIDRs default to empty', () => {
  assert.deepEqual(loadConfig(authEnvironment()).auth?.trustedProxyCidrs, []);
});

test('rejects a malformed CSRF signing key id', () => {
  assert.throws(() => loadConfig(authEnvironment({ CSRF_SIGNING_KEY_ID: 'bad|kid' })), /CSRF_SIGNING_KEY_ID has an invalid format/);
});


test('loadConfig parses complete private object storage configuration', () => {
  const config = loadConfig({
    DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
    OBJECT_STORAGE_ENDPOINT: 'minio',
    OBJECT_STORAGE_PORT: '9000',
    OBJECT_STORAGE_USE_SSL: 'false',
    OBJECT_STORAGE_ACCESS_KEY: 'test-app-key',
    OBJECT_STORAGE_SECRET_KEY: 'test-app-secret',
    OBJECT_STORAGE_BUCKET: 'diarytrader-private',
  });
  assert.deepEqual(config.objectStorage, {
    endpoint: 'minio',
    port: 9000,
    useSsl: false,
    region: 'us-east-1',
    accessKey: 'test-app-key',
    secretKey: 'test-app-secret',
    bucket: 'diarytrader-private',
  });
});

test('object storage configuration is all-or-nothing', () => {
  assert.throws(
    () => loadConfig({
      DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
      OBJECT_STORAGE_ENDPOINT: 'minio',
      OBJECT_STORAGE_ACCESS_KEY: 'test-app-key',
    }),
    /OBJECT_STORAGE_SECRET_KEY is required/,
  );
});

test('object storage endpoint must be a hostname and bucket name must be valid', () => {
  assert.throws(
    () => loadConfig({
      DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
      OBJECT_STORAGE_ENDPOINT: 'http://minio',
      OBJECT_STORAGE_ACCESS_KEY: 'test-app-key',
      OBJECT_STORAGE_SECRET_KEY: 'test-app-secret',
      OBJECT_STORAGE_BUCKET: 'DiaryTrader',
    }),
    /OBJECT_STORAGE_ENDPOINT must be a hostname without a scheme/,
  );
});

test('production requires private object storage', () => {
  const config = loadConfig(authEnvironment());
  assert.throws(() => assertObjectStorageConfigured(config), ConfigError);
});


test('S3-compatible credentials accept Garage key lengths and custom signing region', () => {
  const config = loadConfig({
    DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
    OBJECT_STORAGE_ENDPOINT: 'garage',
    OBJECT_STORAGE_PORT: '3900',
    OBJECT_STORAGE_USE_SSL: 'false',
    OBJECT_STORAGE_REGION: 'garage',
    OBJECT_STORAGE_ACCESS_KEY: 'GK' + 'a'.repeat(24),
    OBJECT_STORAGE_SECRET_KEY: 'b'.repeat(64),
    OBJECT_STORAGE_BUCKET: 'diarytrader-private',
  });
  assert.equal(config.objectStorage?.region, 'garage');
  assert.equal(config.objectStorage?.accessKey.length, 26);
  assert.equal(config.objectStorage?.secretKey.length, 64);
});

test('object storage region rejects malformed values', () => {
  assert.throws(() => loadConfig({
    DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
    OBJECT_STORAGE_ENDPOINT: 'garage',
    OBJECT_STORAGE_ACCESS_KEY: 'test-app-key',
    OBJECT_STORAGE_SECRET_KEY: 'test-app-secret',
    OBJECT_STORAGE_BUCKET: 'diarytrader-private',
    OBJECT_STORAGE_REGION: 'garage region',
  }), /OBJECT_STORAGE_REGION must contain/);
});

test('S3-compatible credentials respect generic length limits', () => {
  assert.throws(
    () => loadConfig({
      DATABASE_URL: 'postgres://app_api:pw@localhost:5432/db',
      OBJECT_STORAGE_ENDPOINT: 'minio',
      OBJECT_STORAGE_ACCESS_KEY: 'x'.repeat(129),
      OBJECT_STORAGE_SECRET_KEY: 'short',
      OBJECT_STORAGE_BUCKET: 'diarytrader-private',
    }),
    /OBJECT_STORAGE_ACCESS_KEY must contain 3 to 128 visible ASCII characters/,
  );
});
