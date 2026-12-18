/**
 * Signed double-submit CSRF tokens.
 *
 * Anonymous tokens are random and self-verifying. Session tokens are
 * deterministically derived from the session ID and its random DB nonce so
 * refresh/recovery can reissue them without storing the token itself.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { AuthKeys } from './keys';
import { constantTimeEqual } from './tokens';

const TOKEN_VERSION = 'v1';
const NONCE_BYTES = 32;
const SIGNATURE_BYTES = 32;
const TOKEN_PATTERN = /^v1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sign(keys: AuthKeys, purpose: 'anonymous' | 'session', subject: string, nonce: Buffer): Buffer {
  const payload = purpose === 'anonymous'
    ? ['diarytrader-csrf', TOKEN_VERSION, keys.csrfSigningKeyId, purpose, nonce.toString('base64url')].join('|')
    : ['diarytrader-csrf', TOKEN_VERSION, keys.csrfSigningKeyId, purpose, subject.toLowerCase(), nonce.toString('base64url')].join('|');
  return createHmac('sha256', keys.csrfSigningKey).update(payload, 'utf8').digest();
}

function encode(nonce: Buffer, signature: Buffer): string {
  return TOKEN_VERSION + '.' + nonce.toString('base64url') + '.' + signature.toString('base64url');
}

function parse(token: string): { nonce: Buffer; signature: Buffer } | undefined {
  if (typeof token !== 'string' || token.length > 128) return undefined;
  const match = TOKEN_PATTERN.exec(token);
  if (match === null) return undefined;
  const nonceText = match[1] as string;
  const signatureText = match[2] as string;
  const nonce = Buffer.from(nonceText, 'base64url');
  const signature = Buffer.from(signatureText, 'base64url');
  if (
    nonce.length !== NONCE_BYTES || signature.length !== SIGNATURE_BYTES ||
    nonce.toString('base64url') !== nonceText ||
    signature.toString('base64url') !== signatureText
  ) return undefined;
  return { nonce, signature };
}

/** Issues a short-lived anonymous CSRF proof. Caller controls cookie Max-Age. */
export function createAnonymousCsrfToken(keys: AuthKeys): string {
  const nonce = randomBytes(NONCE_BYTES);
  return encode(nonce, sign(keys, 'anonymous', '', nonce));
}

/** Derives the stable CSRF token for one active session. */
export function createSessionCsrfToken(keys: AuthKeys, sessionId: string, nonce: Buffer): string {
  if (!UUID_PATTERN.test(sessionId) || nonce.length !== NONCE_BYTES) {
    throw new Error('Invalid session CSRF context');
  }
  return encode(nonce, sign(keys, 'session', sessionId, nonce));
}

/** Verifies an anonymous cookie/header pair using constant-time comparisons. */
export function verifyAnonymousCsrfPair(
  keys: AuthKeys,
  cookieValue: string | undefined,
  headerValue: string | undefined,
): boolean {
  if (cookieValue === undefined || headerValue === undefined) return false;
  const cookie = Buffer.from(cookieValue, 'utf8');
  const header = Buffer.from(headerValue, 'utf8');
  if (!constantTimeEqual(cookie, header)) return false;
  const parsed = parse(cookieValue);
  if (parsed === undefined) return false;
  return constantTimeEqual(parsed.signature, sign(keys, 'anonymous', '', parsed.nonce));
}

/** Verifies the CSRF proof against the exact active session and its DB nonce. */
export function verifySessionCsrfPair(
  keys: AuthKeys,
  sessionId: string,
  nonce: Buffer,
  cookieValue: string | undefined,
  headerValue: string | undefined,
): boolean {
  if (cookieValue === undefined || headerValue === undefined) return false;
  const cookie = Buffer.from(cookieValue, 'utf8');
  const header = Buffer.from(headerValue, 'utf8');
  if (!constantTimeEqual(cookie, header)) return false;
  const parsed = parse(cookieValue);
  if (parsed === undefined || nonce.length !== NONCE_BYTES || !UUID_PATTERN.test(sessionId)) return false;
  return constantTimeEqual(parsed.nonce, nonce) &&
    constantTimeEqual(parsed.signature, sign(keys, 'session', sessionId, nonce));
}
