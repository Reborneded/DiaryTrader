/**
 * Fixed authentication constants (S2).
 *
 * These values are deliberately NOT environment-configurable: they were fixed
 * during the S2 design and are treated as protocol parameters, not tuning
 * knobs. Cookie attributes are likewise fixed (see `http/cookies.ts`).
 */

/** Access-token (JWT) lifetime in seconds (5 minutes, memory-only). */
export const ACCESS_TOKEN_TTL_SECONDS = 300;

/** Allowed future clock skew for JWT `iat` (1 minute). */
export const JWT_FUTURE_SKEW_SECONDS = 60;

/** Maximum accepted age of `initData.auth_date` (5 minutes). */
export const INIT_DATA_MAX_AGE_SECONDS = 300;

/** Allowed future clock skew for `initData.auth_date` (1 minute). */
export const INIT_DATA_FUTURE_SKEW_SECONDS = 60;

/**
 * Maximum accepted length of a raw `initData` string. Telegram `initData` is a
 * small query string; anything larger is rejected before parsing to bound work.
 */
export const INIT_DATA_MAX_BYTES = 16 * 1024;

/** `hash` is a lowercase hex-encoded HMAC-SHA256 digest (32 bytes → 64 chars). */
export const INIT_DATA_HASH_HEX_LENGTH = 64;

/** Maximum value of a PostgreSQL `BIGINT` (signed 64-bit), as a decimal string. */
export const PG_BIGINT_MAX = '9223372036854775807';

/** Refresh-token lifetime in seconds (30 days), per token. */
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Session idle lifetime in seconds (30 days). */
export const SESSION_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Session absolute lifetime in seconds (90 days). */
export const SESSION_ABSOLUTE_TTL_SECONDS = 90 * 24 * 60 * 60;

/** Refresh-rotation idempotency window in seconds (15 seconds). */
export const REFRESH_ROTATION_WINDOW_SECONDS = 15;

/** Retention: refresh tokens are deleted this long after a session ends. */
export const TOKEN_RETENTION_AFTER_SESSION_END_SECONDS = 30 * 24 * 60 * 60;

/** Retention: sessions are deleted this long after they end. */
export const SESSION_RETENTION_AFTER_END_SECONDS = 90 * 24 * 60 * 60;

/** Path scope for refresh and binding cookies. */
export const COOKIE_PATH = '/api/v1/auth';
/** CSRF must accompany authenticated requests outside the auth route prefix. */
export const CSRF_COOKIE_PATH = '/api/v1';

export const REFRESH_COOKIE_NAME = 'dt_refresh';
export const REFRESH_BINDING_COOKIE_NAME = 'dt_refresh_binding';
export const CSRF_COOKIE_NAME = 'dt_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';
export const PROBE_COOKIE_NAME = 'dt_probe';

/** Probe cookie lifetime in seconds (1 minute). */
export const PROBE_COOKIE_MAX_AGE_SECONDS = 60;

/** Maximum accepted JSON request body size for auth endpoints (16 KiB). */
export const MAX_JSON_BODY_BYTES = 16 * 1024;

/** User account statuses. */
export type UserStatus = 'active' | 'blocked' | 'deleted';

/** Reason codes recorded when a session is revoked. */
export type SessionRevokedReason = 'logout' | 'refresh_reuse' | 'admin';
