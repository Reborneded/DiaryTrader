/**
 * Opaque token generation and hashing.
 *
 * Refresh tokens are 256-bit values produced by a CSPRNG and transported as
 * base64url. Only their SHA-256 digest is persisted (`bytea`), never the token
 * itself. Comparison is constant-time.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const REFRESH_TOKEN_BYTES = 32; // 256 bits
const PROBE_VALUE_BYTES = 32; // 256 bits
const REFRESH_BINDING_BYTES = 32; // 256 bits

/** Generates a new opaque refresh token (base64url, 256 bits). */
export function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
}

/** Returns the SHA-256 digest of a refresh token. */
export function hashRefreshToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Hashes a client-generated login idempotency/recovery proof with purpose separation. */
export function hashLoginRecoveryProof(purpose: 'idempotency' | 'recovery', value: string): Buffer {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new Error('Login recovery proof must be a 256-bit base64url value');
  }
  return createHash('sha256')
    .update('diarytrader-login-proof|v1|' + purpose + '|' + value, 'utf8')
    .digest();
}

/** Generates an independent refresh-binding value (base64url, 256 bits). */
export function generateRefreshBindingValue(): string {
  return randomBytes(REFRESH_BINDING_BYTES).toString('base64url');
}

/** Returns the SHA-256 digest of a refresh-binding value. */
export function hashRefreshBinding(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
/** Generates a random probe value (base64url, 256 bits). */
export function generateProbeValue(): string {
  return randomBytes(PROBE_VALUE_BYTES).toString('base64url');
}

/** Constant-time equality for two buffers of equal length. */
export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}
