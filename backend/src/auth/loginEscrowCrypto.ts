/**
 * AES-256-GCM encryption for the short-lived initial-login recovery escrow.
 * The escrow contains both the initial refresh token and its session binding.
 * It uses a dedicated key set and AAD scoped to fingerprint/session/key ID.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AuthKeys } from './keys';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface LoginEscrowCredentials {
  readonly refreshToken: string;
  readonly bindingValue: string;
}

export interface EncryptedLoginEscrow {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly keyId: string;
}

export function buildLoginEscrowAad(fingerprint: string, sessionId: string, keyId: string): Buffer {
  if (!FINGERPRINT_PATTERN.test(fingerprint) || !UUID_PATTERN.test(sessionId) ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) {
    throw new Error('Invalid login escrow context');
  }
  return Buffer.from(
    ['diarytrader-login-escrow', 'v1', fingerprint, sessionId.toLowerCase(), keyId].join('|'),
    'utf8',
  );
}

export function encryptLoginEscrow(
  keys: AuthKeys,
  credentials: LoginEscrowCredentials,
  fingerprint: string,
  sessionId: string,
): EncryptedLoginEscrow {
  if (!TOKEN_PATTERN.test(credentials.refreshToken) || !TOKEN_PATTERN.test(credentials.bindingValue)) {
    throw new Error('Invalid login escrow credential format');
  }
  const key = keys.loginEscrowKeyById.get(keys.activeLoginEscrowKid);
  if (key === undefined) throw new Error('Active login escrow key is not loaded');
  const nonce = randomBytes(NONCE_BYTES);
  const aad = buildLoginEscrowAad(fingerprint, sessionId, key.kid);
  const cipher = createCipheriv('aes-256-gcm', key.key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(credentials), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { ciphertext, nonce, keyId: key.kid };
}

/** Returns undefined for unknown keys, invalid context, or AEAD failure. */
export function decryptLoginEscrow(
  keys: AuthKeys,
  encrypted: EncryptedLoginEscrow,
  fingerprint: string,
  sessionId: string,
): LoginEscrowCredentials | undefined {
  const key = keys.loginEscrowKeyById.get(encrypted.keyId);
  if (key === undefined || encrypted.nonce.length !== NONCE_BYTES ||
      encrypted.ciphertext.length <= TAG_BYTES) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, encrypted.nonce);
    decipher.setAAD(buildLoginEscrowAad(fingerprint, sessionId, encrypted.keyId));
    decipher.setAuthTag(encrypted.ciphertext.subarray(-TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(encrypted.ciphertext.subarray(0, -TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
    const value: unknown = JSON.parse(plaintext);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'bindingValue,refreshToken' ||
        typeof record.refreshToken !== 'string' || !TOKEN_PATTERN.test(record.refreshToken) ||
        typeof record.bindingValue !== 'string' || !TOKEN_PATTERN.test(record.bindingValue)) {
      return undefined;
    }
    return { refreshToken: record.refreshToken, bindingValue: record.bindingValue };
  } catch {
    return undefined;
  }
}
