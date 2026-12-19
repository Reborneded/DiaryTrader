/**
 * Environment configuration loading and validation.
 *
 * Responsibilities:
 *  - read configuration exclusively from environment variables;
 *  - validate types and required values with clear, secret-free error messages;
 *  - fail fast on invalid configuration.
 *
 * Connection separation (S1):
 *  - DATABASE_URL            в†’ runtime role (app_api)
 *  - MIGRATIONS_DATABASE_URL в†’ migration role (app_owner)
 *  - ADMIN_DATABASE_URL      в†’ bootstrap/admin role (setup only)
 *
 * Authentication (S2):
 *  - the optional {@link AuthConfig} block is parsed here when present;
 *  - it is intentionally optional so that existing behavior (and tests) that
 *    only exercise the S1 database configuration remain unchanged;
 *  - presence of the auth block in production is enforced at process startup
 *    (see `index.ts` / {@link assertAuthConfigured}), NOT inside `loadConfig`,
 *    because `loadConfig` must remain usable with a minimal S1 configuration.
 *
 * Key rotation (S2): several JWT keys may be configured (`JWT_KEYS`) with one
 * explicit active signing key (`JWT_ACTIVE_KID`). Older public keys stay
 * published so previously issued access tokens can still be verified.
 *
 * No secrets are ever logged. Error messages never echo variable values.
 */

import { isValidIpCidr } from '../lib/clientAddress';

export type NodeEnv = 'development' | 'test' | 'production';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** An ES256 (P-256) JWT key; verification-only keys need no private half. */
export interface JwtKeyConfig {
  /** Key ID published in the JWT header and in the JWKS document. */
  readonly kid: string;
  /** PEM-encoded EC P-256 private key; required for the active signing key. */
  readonly privateKeyPem?: string;
  /** PEM-encoded EC P-256 public key used to publish the JWKS. */
  readonly publicKeyPem: string;
}

/** A single AES-256-GCM key used to encrypt a refresh-token successor. */
export interface SuccessorKeyConfig {
  /** Key ID stored alongside the ciphertext so it can be decrypted later. */
  readonly kid: string;
  /** Base64-encoded 32-byte AES-256 key. */
  readonly keyBase64: string;
}

/** A dedicated AES-256-GCM key used only for short-lived login recovery escrow. */
export interface LoginEscrowKeyConfig {
  readonly kid: string;
  readonly keyBase64: string;
}

/** Optional authentication configuration (S2). */
export interface AuthConfig {
  /** Telegram bot token; the HMAC secret for `initData` verification. */
  readonly botToken: string;
  readonly jwtIssuer: string;
  readonly jwtAudience: string;
  /** All configured JWT keys. */
  readonly jwtKeys: readonly JwtKeyConfig[];
  /** The `kid` of the key used to SIGN access tokens. */
  readonly jwtActiveKid: string;
  /** Successor keys; the first entry is the active encryption key. */
  readonly refreshSuccessorKeys: readonly SuccessorKeyConfig[];
  /** Login escrow keys; the first entry is the active encryption key. */
  readonly loginEscrowKeys: readonly LoginEscrowKeyConfig[];
  /** Dedicated keyed fingerprint secret for verified Telegram initData. */
  readonly initDataFingerprintKeyBase64: string;
  /** Dedicated CSRF token signing key ID. */
  readonly csrfSigningKeyId: string;
  /** Dedicated 32-byte CSRF token signing key. */
  readonly csrfSigningKeyBase64: string;
  /** Independent 32-byte HMAC key for rate-limit bucket identifiers. */
  readonly rateLimitHmacKeyBase64: string;
  /** Explicitly trusted reverse-proxy CIDRs; empty means no forwarded IP trust. */
  readonly trustedProxyCidrs: readonly string[];
  /** Base64-encoded 32-byte key used to sign the cookie-probe cookie. */
  readonly probeKeyBase64: string;
  /** Key id for the database RLS-context HMAC key. */
  readonly rlsContextKeyId: string;
  /** Base64-encoded 32-byte database RLS-context HMAC key. */
  readonly rlsContextKeyBase64: string;
  /** Explicit SameSite policy; deployment must verify supported Telegram WebViews. */
  readonly cookieSameSite: 'lax' | 'strict' | 'none';
  /** Allowed origins for state-changing cookie-authenticated requests. */
  readonly allowedOrigins: readonly string[];
}

export interface ObjectStorageConfig {
  readonly endpoint: string;
  readonly port: number;
  readonly useSsl: boolean;
  /** S3 Signature V4 region (Garage commonly uses "garage"). */
  readonly region: string;
  readonly accessKey: string;
  readonly secretKey: string;
  readonly bucket: string;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** Runtime connection (app_api). */
  readonly databaseUrl: string;
  /** Migration connection (app_owner). Optional for the runtime process. */
  readonly migrationsDatabaseUrl?: string;
  /** Bootstrap/admin connection. Optional; used only for role setup. */
  readonly adminDatabaseUrl?: string;
  readonly dbPoolMax: number;
  /** Optional private S3-compatible object storage. Required in production. */
  readonly objectStorage?: ObjectStorageConfig;
  /** Optional authentication configuration; absent when not provided. */
  readonly auth?: AuthConfig;
}

export class ConfigError extends Error {
  public override readonly name = 'ConfigError';
}

const NODE_ENVS: readonly NodeEnv[] = ['development', 'test', 'production'];
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

const DEFAULT_JWT_ISSUER = 'diarytrader';
const DEFAULT_JWT_AUDIENCE = 'diarytrader-api';
const DEFAULT_DEV_ORIGIN = 'http://localhost:3000';

const MAX_ISSUER_AUDIENCE_LENGTH = 256;
const MAX_KID_LENGTH = 64;
const KID_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Environment variables that, when any one of them is present, switch on full
 * authentication configuration validation.
 */
const AUTH_PRESENCE_NAMES = [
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
] as const;

function readString(env: NodeJS.ProcessEnv, name: string, problems: string[]): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    problems.push(`${name} is required`);
    return undefined;
  }
  return raw;
}

function readEnum<T extends string>(
  env: NodeJS.ProcessEnv,
  name: string,
  allowed: readonly T[],
  fallback: T,
  problems: string[],
): T {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = raw.trim() as T;
  if (!allowed.includes(value)) {
    problems.push(`${name} must be one of: ${allowed.join(', ')}`);
    return fallback;
  }
  return value;
}

function readInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

function isPostgresUrl(value: string): boolean {
  return value.startsWith('postgres://') || value.startsWith('postgresql://');
}

function readOptionalPostgresUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  problems: string[],
): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  if (!isPostgresUrl(raw)) {
    problems.push(`${name} must start with postgres:// or postgresql://`);
    return undefined;
  }
  return raw;
}

/** Returns a trimmed value, or `undefined` when unset/empty. */
function readOptionalValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  return raw.trim();
}

/**
 * Normalizes a PEM value passed through the environment. Literal `\n` escape
 * sequences (common in `.env` files and secret stores) are converted to real
 * newlines; values already containing newlines are returned unchanged.
 */
function normalizePem(value: string): string {
  return value.replace(/\\n/g, '\n');
}

/**
 * Strictly validates Base64: charset and canonical encoding must round-trip.
 * Returns the decoded buffer, or `undefined` on any problem. Never echoes the
 * input value.
 */
function decodeBase64Strict(value: string): Buffer | undefined {
  const normalized = value.replace(/\s+/g, '');
  if (normalized === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return undefined;
  }
  const decoded = Buffer.from(normalized, 'base64');
  const canonical = decoded.toString('base64').replace(/=+$/, '');
  if (canonical !== normalized.replace(/=+$/, '')) {
    return undefined;
  }
  return decoded;
}

/** Validates a key id (`kid`). Returns `true` when acceptable. */
function isValidKid(kid: string): boolean {
  return kid.length >= 1 && kid.length <= MAX_KID_LENGTH && KID_PATTERN.test(kid);
}

/** Parses `REFRESH_SUCCESSOR_KEYS` (JSON array of `{ kid, keyBase64 }`). */
function parseSuccessorKeys(raw: string, problems: string[]): SuccessorKeyConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    problems.push('REFRESH_SUCCESSOR_KEYS must be valid JSON');
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    problems.push('REFRESH_SUCCESSOR_KEYS must be a non-empty JSON array');
    return [];
  }

  const keys: SuccessorKeyConfig[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    const record = (item ?? {}) as Record<string, unknown>;
    const kid = typeof record.kid === 'string' ? record.kid.trim() : '';
    const keyBase64 = typeof record.keyBase64 === 'string' ? record.keyBase64.trim() : '';
    if (kid === '' || keyBase64 === '') {
      problems.push('REFRESH_SUCCESSOR_KEYS entries must contain non-empty "kid" and "keyBase64"');
      continue;
    }
    if (!isValidKid(kid)) {
      problems.push('REFRESH_SUCCESSOR_KEYS "kid" has an invalid format');
      continue;
    }
    if (seen.has(kid)) {
      problems.push('REFRESH_SUCCESSOR_KEYS "kid" values must be unique');
      continue;
    }
    const decoded = decodeBase64Strict(keyBase64);
    if (decoded === undefined || decoded.length !== 32) {
      problems.push(`REFRESH_SUCCESSOR_KEYS entry "${kid}" must be a base64-encoded 32-byte key`);
      continue;
    }
    seen.add(kid);
    keys.push({ kid, keyBase64 });
  }
  return keys;
}

/** Parses LOGIN_ESCROW_KEYS (JSON array of { kid, keyBase64 }). */
function parseLoginEscrowKeys(raw: string, problems: string[]): LoginEscrowKeyConfig[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { problems.push('LOGIN_ESCROW_KEYS must be valid JSON'); return []; }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    problems.push('LOGIN_ESCROW_KEYS must be a non-empty JSON array'); return [];
  }
  const keys: LoginEscrowKeyConfig[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    const record = (item ?? {}) as Record<string, unknown>;
    const kid = typeof record.kid === 'string' ? record.kid.trim() : '';
    const keyBase64 = typeof record.keyBase64 === 'string' ? record.keyBase64.trim() : '';
    if (kid === '' || keyBase64 === '') { problems.push('LOGIN_ESCROW_KEYS entries must contain non-empty kid and keyBase64'); continue; }
    if (!isValidKid(kid)) { problems.push('LOGIN_ESCROW_KEYS kid has an invalid format'); continue; }
    if (seen.has(kid)) { problems.push('LOGIN_ESCROW_KEYS kid values must be unique'); continue; }
    const decoded = decodeBase64Strict(keyBase64);
    if (decoded === undefined || decoded.length !== 32) { problems.push('LOGIN_ESCROW_KEYS entries must contain a base64-encoded 32-byte key'); continue; }
    seen.add(kid); keys.push({ kid, keyBase64 });
  }
  return keys;
}

/**
 * Parses the JWT key configuration. Supports a JSON array (`JWT_KEYS`) with an
 * explicit active key (`JWT_ACTIVE_KID`), and the legacy single-key variables
 * (`JWT_KID`, `JWT_PRIVATE_KEY_PEM`, `JWT_PUBLIC_KEY_PEM`).
 */
function parseJwtKeys(
  env: NodeJS.ProcessEnv,
  problems: string[],
): { keys: JwtKeyConfig[]; activeKid?: string } {
  const rawKeys = readOptionalValue(env, 'JWT_KEYS');
  const activeKid = readOptionalValue(env, 'JWT_ACTIVE_KID');
  const keys: JwtKeyConfig[] = [];
  const seen = new Set<string>();

  const pushKey = (
    kid: string,
    privateRaw: string | undefined,
    publicRaw: string,
  ): void => {
    if (kid === '' || publicRaw.trim() === '') {
      problems.push('Each JWT key must contain non-empty "kid" and "publicKeyPem"');
      return;
    }
    if (!isValidKid(kid)) {
      problems.push('JWT key "kid" has an invalid format');
      return;
    }
    if (seen.has(kid)) {
      problems.push('JWT key ids must be unique');
      return;
    }
    seen.add(kid);
    const privateKeyPem =
      privateRaw !== undefined && privateRaw.trim() !== ''
        ? normalizePem(privateRaw)
        : undefined;
    keys.push({
      kid,
      ...(privateKeyPem === undefined ? {} : { privateKeyPem }),
      publicKeyPem: normalizePem(publicRaw),
    });
  };

  if (rawKeys !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawKeys);
    } catch {
      problems.push('JWT_KEYS must be valid JSON');
      return { keys };
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      problems.push('JWT_KEYS must be a non-empty JSON array');
      return { keys };
    }
    for (const item of parsed) {
      const record = (item ?? {}) as Record<string, unknown>;
      if (record.privateKeyPem !== undefined && typeof record.privateKeyPem !== 'string') {
        problems.push('JWT key "privateKeyPem" must be a string when provided');
      }
      pushKey(
        typeof record.kid === 'string' ? record.kid.trim() : '',
        typeof record.privateKeyPem === 'string' ? record.privateKeyPem : undefined,
        typeof record.publicKeyPem === 'string' ? record.publicKeyPem : '',
      );
    }
  } else {
    const kid = readOptionalValue(env, 'JWT_KID');
    const privateRaw = readOptionalValue(env, 'JWT_PRIVATE_KEY_PEM');
    const publicRaw = readOptionalValue(env, 'JWT_PUBLIC_KEY_PEM');
    if (kid === undefined) {
      problems.push('JWT_KID is required');
    }
    if (privateRaw === undefined) {
      problems.push('JWT_PRIVATE_KEY_PEM is required');
    }
    if (publicRaw === undefined) {
      problems.push('JWT_PUBLIC_KEY_PEM is required');
    }
    if (kid !== undefined && privateRaw !== undefined && publicRaw !== undefined) {
      pushKey(kid, privateRaw, publicRaw);
    }
  }

  return { keys, activeKid };
}

/** Parses `ALLOWED_ORIGINS` (comma-separated absolute origins). */
function parseAllowedOrigins(
  raw: string | undefined,
  nodeEnv: NodeEnv,
  problems: string[],
): string[] {
  if (raw === undefined) {
    if (nodeEnv === 'production') {
      problems.push('ALLOWED_ORIGINS is required in production');
      return [];
    }
    return [DEFAULT_DEV_ORIGIN];
  }

  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value === '') {
      continue;
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      problems.push('ALLOWED_ORIGINS must contain absolute origins (e.g. https://example.com)');
      return [];
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      problems.push('ALLOWED_ORIGINS entries must use the http or https scheme');
      return [];
    }
    if (url.username !== '' || url.password !== '') {
      problems.push('ALLOWED_ORIGINS entries must not contain a username or password');
      return [];
    }
    // Origins must be scheme://host[:port] with no path, query or fragment.
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      problems.push('ALLOWED_ORIGINS entries must not contain a path, query or fragment');
      return [];
    }
    if (url.protocol === 'http:') {
      const isLocalhost =
        url.hostname === 'localhost' ||
        url.hostname === '127.0.0.1' ||
        url.hostname === '[::1]' ||
        url.hostname === '::1';
      if (nodeEnv === 'production') {
        problems.push('ALLOWED_ORIGINS must use HTTPS in production');
        return [];
      }
      if (!isLocalhost) {
        problems.push('ALLOWED_ORIGINS may use HTTP only for localhost outside production');
        return [];
      }
    }
    origins.push(url.origin);
  }

  if (origins.length === 0) {
    problems.push('ALLOWED_ORIGINS must contain at least one origin');
  }
  return origins;
}

function parseTrustedProxyCidrs(raw: string | undefined, problems: string[]): string[] {
  if (raw === undefined) return [];
  const parts = raw.split(',').map((value) => value.trim());
  if (parts.some((value) => value === '')) {
    problems.push('TRUSTED_PROXY_CIDRS must not contain empty entries');
    return [];
  }
  const values = parts;
  const result: string[] = [];
  for (const value of values) {
    if (!isValidIpCidr(value)) {
      problems.push('TRUSTED_PROXY_CIDRS must contain valid IPv4/IPv6 CIDR ranges');
      return [];
    }
    if (!result.includes(value)) result.push(value);
  }
  return result;
}

/** Validates an issuer/audience value. */
function validateIssuerAudience(name: string, value: string, problems: string[]): string {
  if (value === '' || value.length > MAX_ISSUER_AUDIENCE_LENGTH) {
    problems.push(`${name} must be a non-empty value of at most ${MAX_ISSUER_AUDIENCE_LENGTH} characters`);
  }
  return value;
}

/** Parses the optional authentication block. Returns `undefined` when unset. */
function readAuthConfig(
  env: NodeJS.ProcessEnv,
  nodeEnv: NodeEnv,
  problems: string[],
): AuthConfig | undefined {
  const present = AUTH_PRESENCE_NAMES.some((name) => {
    const raw = env[name];
    return raw !== undefined && raw.trim() !== '';
  });

  if (!present) {
    return undefined;
  }

  const botToken = readString(env, 'TELEGRAM_BOT_TOKEN', problems);

  const { keys: jwtKeys, activeKid } = parseJwtKeys(env, problems);

  const successorRaw = readOptionalValue(env, 'REFRESH_SUCCESSOR_KEYS');
  if (successorRaw === undefined) {
    problems.push('REFRESH_SUCCESSOR_KEYS is required');
  }
  const refreshSuccessorKeys =
    successorRaw === undefined ? [] : parseSuccessorKeys(successorRaw, problems);

  const loginEscrowRaw = readOptionalValue(env, 'LOGIN_ESCROW_KEYS');
  if (loginEscrowRaw === undefined) problems.push('LOGIN_ESCROW_KEYS is required');
  const loginEscrowKeys = loginEscrowRaw === undefined ? [] : parseLoginEscrowKeys(loginEscrowRaw, problems);
  const initDataFingerprintKeyBase64 = readOptionalValue(env, 'INITDATA_FINGERPRINT_KEY_BASE64');
  if (initDataFingerprintKeyBase64 === undefined) problems.push('INITDATA_FINGERPRINT_KEY_BASE64 is required');
  else { const decoded = decodeBase64Strict(initDataFingerprintKeyBase64); if (decoded === undefined || decoded.length !== 32) problems.push('INITDATA_FINGERPRINT_KEY_BASE64 must be a base64-encoded 32-byte key'); }
  const csrfSigningKeyId = readOptionalValue(env, 'CSRF_SIGNING_KEY_ID');
  if (csrfSigningKeyId === undefined) problems.push('CSRF_SIGNING_KEY_ID is required');
  else if (!isValidKid(csrfSigningKeyId)) problems.push('CSRF_SIGNING_KEY_ID has an invalid format');
  const csrfSigningKeyBase64 = readOptionalValue(env, 'CSRF_SIGNING_KEY_BASE64');
  if (csrfSigningKeyBase64 === undefined) problems.push('CSRF_SIGNING_KEY_BASE64 is required');
  else { const decoded = decodeBase64Strict(csrfSigningKeyBase64); if (decoded === undefined || decoded.length !== 32) problems.push('CSRF_SIGNING_KEY_BASE64 must be a base64-encoded 32-byte key'); }

  const rateLimitHmacKeyBase64 = readOptionalValue(env, 'RATE_LIMIT_HMAC_KEY_BASE64');
  if (rateLimitHmacKeyBase64 === undefined) {
    problems.push('RATE_LIMIT_HMAC_KEY_BASE64 is required');
  } else {
    const decoded = decodeBase64Strict(rateLimitHmacKeyBase64);
    if (decoded === undefined || decoded.length !== 32) {
      problems.push('RATE_LIMIT_HMAC_KEY_BASE64 must be a base64-encoded 32-byte key');
    }
  }

  const trustedProxyCidrs = parseTrustedProxyCidrs(
    readOptionalValue(env, 'TRUSTED_PROXY_CIDRS'),
    problems,
  );

  const probeKeyBase64 = readOptionalValue(env, 'PROBE_COOKIE_KEY_BASE64');
  if (probeKeyBase64 === undefined) {
    problems.push('PROBE_COOKIE_KEY_BASE64 is required');
  } else {
    const decoded = decodeBase64Strict(probeKeyBase64);
    if (decoded === undefined || decoded.length !== 32) {
      problems.push('PROBE_COOKIE_KEY_BASE64 must be a base64-encoded 32-byte key');
    }
  }

  const rlsContextKeyId = readOptionalValue(env, 'RLS_CONTEXT_HMAC_KEY_ID');
  if (rlsContextKeyId === undefined) {
    problems.push('RLS_CONTEXT_HMAC_KEY_ID is required');
  } else if (!isValidKid(rlsContextKeyId)) {
    problems.push('RLS_CONTEXT_HMAC_KEY_ID has an invalid format');
  }

  const rlsContextKeyBase64 = readOptionalValue(env, 'RLS_CONTEXT_HMAC_KEY_BASE64');
  if (rlsContextKeyBase64 === undefined) {
    problems.push('RLS_CONTEXT_HMAC_KEY_BASE64 is required');
  } else {
    const decoded = decodeBase64Strict(rlsContextKeyBase64);
    if (decoded === undefined || decoded.length !== 32) {
      problems.push('RLS_CONTEXT_HMAC_KEY_BASE64 must be a base64-encoded 32-byte key');
    }
  }

  const cookieSameSiteRaw = readOptionalValue(env, 'AUTH_COOKIE_SAME_SITE');
  const cookieSameSite = cookieSameSiteRaw === undefined ? undefined : cookieSameSiteRaw.toLowerCase();
  if (cookieSameSite === undefined) problems.push('AUTH_COOKIE_SAME_SITE is required');
  else if (!['lax', 'strict', 'none'].includes(cookieSameSite)) problems.push('AUTH_COOKIE_SAME_SITE must be lax, strict or none');

  const allowedOrigins = parseAllowedOrigins(
    readOptionalValue(env, 'ALLOWED_ORIGINS'),
    nodeEnv,
    problems,
  );

  const jwtIssuer = validateIssuerAudience(
    'JWT_ISSUER',
    readOptionalValue(env, 'JWT_ISSUER') ?? DEFAULT_JWT_ISSUER,
    problems,
  );
  const jwtAudience = validateIssuerAudience(
    'JWT_AUDIENCE',
    readOptionalValue(env, 'JWT_AUDIENCE') ?? DEFAULT_JWT_AUDIENCE,
    problems,
  );

  // Resolve the active signing key: an explicit `JWT_ACTIVE_KID`, else the
  // first configured key.
  const resolvedActiveKid = activeKid ?? jwtKeys[0]?.kid;
  if (jwtKeys.length === 0) {
    problems.push('At least one JWT key is required');
  } else if (resolvedActiveKid === undefined || !jwtKeys.some((k) => k.kid === resolvedActiveKid)) {
    problems.push('JWT_ACTIVE_KID must reference one of the configured JWT keys');
  } else if (jwtKeys.find((key) => key.kid === resolvedActiveKid)?.privateKeyPem === undefined) {
    problems.push('The active JWT key must contain a non-empty "privateKeyPem"');
  }

  if (
    problems.length > 0 ||
    botToken === undefined ||
    jwtKeys.length === 0 ||
    resolvedActiveKid === undefined ||
    probeKeyBase64 === undefined ||
    rlsContextKeyId === undefined ||
    rlsContextKeyBase64 === undefined || loginEscrowKeys.length === 0 ||
    initDataFingerprintKeyBase64 === undefined || csrfSigningKeyId === undefined ||
    csrfSigningKeyBase64 === undefined || rateLimitHmacKeyBase64 === undefined || cookieSameSite === undefined
  ) {
    return undefined;
  }

  return {
    botToken,
    jwtIssuer,
    jwtAudience,
    jwtKeys,
    jwtActiveKid: resolvedActiveKid,
    refreshSuccessorKeys,
    loginEscrowKeys,
    initDataFingerprintKeyBase64,
    csrfSigningKeyId,
    csrfSigningKeyBase64,
    rateLimitHmacKeyBase64,
    trustedProxyCidrs,
    probeKeyBase64,
    rlsContextKeyId,
    rlsContextKeyBase64,
    cookieSameSite: cookieSameSite as 'lax' | 'strict' | 'none',
    allowedOrigins,
  };
}

function readObjectStorageConfig(
  env: NodeJS.ProcessEnv,
  problems: string[],
): ObjectStorageConfig | undefined {
  const names = ['OBJECT_STORAGE_ENDPOINT', 'OBJECT_STORAGE_PORT', 'OBJECT_STORAGE_USE_SSL',
    'OBJECT_STORAGE_REGION', 'OBJECT_STORAGE_ACCESS_KEY', 'OBJECT_STORAGE_SECRET_KEY', 'OBJECT_STORAGE_BUCKET'];
  const present = names.some((name) => readOptionalValue(env, name) !== undefined);
  if (!present) return undefined;

  const endpoint = readOptionalValue(env, 'OBJECT_STORAGE_ENDPOINT');
  const accessKey = readOptionalValue(env, 'OBJECT_STORAGE_ACCESS_KEY');
  const secretKey = readOptionalValue(env, 'OBJECT_STORAGE_SECRET_KEY');
  const bucket = readOptionalValue(env, 'OBJECT_STORAGE_BUCKET');
  const port = readInt(env, 'OBJECT_STORAGE_PORT', 9000, 1, 65535, problems);
  const region = readOptionalValue(env, 'OBJECT_STORAGE_REGION') ?? 'us-east-1';
  const sslRaw = readOptionalValue(env, 'OBJECT_STORAGE_USE_SSL') ?? 'false';
  if (endpoint === undefined) problems.push('OBJECT_STORAGE_ENDPOINT is required when object storage is configured');
  else if (!/^[A-Za-z0-9.-]+$/.test(endpoint)) problems.push('OBJECT_STORAGE_ENDPOINT must be a hostname without a scheme');
  if (accessKey === undefined) problems.push('OBJECT_STORAGE_ACCESS_KEY is required when object storage is configured');
  else if (accessKey.length < 3 || accessKey.length > 128 || /[^\x21-\x7E]/.test(accessKey)) problems.push('OBJECT_STORAGE_ACCESS_KEY must contain 3 to 128 visible ASCII characters');
  if (secretKey === undefined) problems.push('OBJECT_STORAGE_SECRET_KEY is required when object storage is configured');
  else if (secretKey.length < 8 || secretKey.length > 128 || /[^\x21-\x7E]/.test(secretKey)) problems.push('OBJECT_STORAGE_SECRET_KEY must contain 8 to 128 visible ASCII characters');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(region)) problems.push('OBJECT_STORAGE_REGION must contain 1 to 63 letters, digits, dots, underscores or hyphens');
  if (bucket === undefined) problems.push('OBJECT_STORAGE_BUCKET is required when object storage is configured');
  else if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) problems.push('OBJECT_STORAGE_BUCKET has an invalid format');
  if (sslRaw !== 'true' && sslRaw !== 'false') problems.push('OBJECT_STORAGE_USE_SSL must be true or false');
  if (problems.length > 0 || endpoint === undefined || accessKey === undefined || secretKey === undefined || bucket === undefined) {
    return undefined;
  }
  return { endpoint, port, useSsl: sslRaw === 'true', region, accessKey, secretKey, bucket };
}

/**
 * Validates and returns the application configuration.
 * Throws {@link ConfigError} listing all detected problems.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const problems: string[] = [];

  const nodeEnv = readEnum(env, 'NODE_ENV', NODE_ENVS, 'development', problems);
  const logLevel = readEnum(env, 'LOG_LEVEL', LOG_LEVELS, 'info', problems);
  const port = readInt(env, 'PORT', 3001, 1, 65535, problems);
  const dbPoolMax = readInt(env, 'DB_POOL_MAX', 10, 1, 100, problems);

  const databaseUrl = readString(env, 'DATABASE_URL', problems);
  if (databaseUrl !== undefined && !isPostgresUrl(databaseUrl)) {
    problems.push('DATABASE_URL must start with postgres:// or postgresql://');
  }

  const migrationsDatabaseUrl = readOptionalPostgresUrl(env, 'MIGRATIONS_DATABASE_URL', problems);
  const adminDatabaseUrl = readOptionalPostgresUrl(env, 'ADMIN_DATABASE_URL', problems);

  // Enforce connection separation: privileged connections must not coincide
  // with the runtime connection.
  if (migrationsDatabaseUrl !== undefined && migrationsDatabaseUrl === databaseUrl) {
    problems.push('MIGRATIONS_DATABASE_URL must differ from DATABASE_URL');
  }
  if (adminDatabaseUrl !== undefined && adminDatabaseUrl === databaseUrl) {
    problems.push('ADMIN_DATABASE_URL must differ from DATABASE_URL');
  }

  const auth = readAuthConfig(env, nodeEnv, problems);
  const objectStorage = readObjectStorageConfig(env, problems);

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }

  return {
    nodeEnv,
    port,
    logLevel,
    // Safe: validated above (present and valid scheme).
    databaseUrl: databaseUrl as string,
    migrationsDatabaseUrl,
    adminDatabaseUrl,
    dbPoolMax,
    objectStorage,
    auth,
  };
}

/** Returns private object-storage configuration, failing closed in production. */
export function assertObjectStorageConfigured(config: AppConfig): ObjectStorageConfig {
  if (config.objectStorage === undefined) {
    throw new ConfigError(
      'Private object storage is required in production. Set: OBJECT_STORAGE_ENDPOINT, OBJECT_STORAGE_PORT, OBJECT_STORAGE_USE_SSL, OBJECT_STORAGE_ACCESS_KEY, OBJECT_STORAGE_SECRET_KEY, OBJECT_STORAGE_BUCKET',
    );
  }
  return config.objectStorage;
}

/**
 * Returns authentication configuration, failing closed in production when it
 * is absent. `loadConfig` remains usable with minimal non-auth configurations.
 */
export function assertAuthConfigured(config: AppConfig): AuthConfig {
  if (config.auth === undefined) {
    throw new ConfigError(
      'Authentication configuration is required in production. Set: ' +
        `${AUTH_PRESENCE_NAMES.join(', ')}, ALLOWED_ORIGINS`,
    );
  }
  return config.auth;
}
