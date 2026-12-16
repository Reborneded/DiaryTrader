/**
 * AES-256-GCM encryption of a refresh-token successor (rotation, variant B).
 *
 * When a refresh token is first used, its successor is generated immediately
 * and stored ENCRYPTED on the old token row. This lets an idempotent replay of
 * the same old token (within the rotation window) return the same successor
 * without re-issuing a different one.
 *
 * Additional authenticated data (AAD) binds the ciphertext to its context:
 * `session_id:old_token_id:kid`. A 12-byte random nonce is used per encryption.
 * The 16-byte GCM authentication tag is appended to the ciphertext.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { AuthKeys } from './keys';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptedSuccessor {
  readonly ciphertext: Buffer;
  readonly nonce: Buffer;
  readonly keyId: string;
}

/** Builds the AAD string binding ciphertext to its session/token/key context. */
export function buildSuccessorAad(sessionId: string, tokenId: string, keyId: string): string {
  return `${sessionId}:${tokenId}:${keyId}`;
}

/** Encrypts a successor token with the active successor key. */
export function encryptSuccessor(
  keys: AuthKeys,
  plaintext: string,
  sessionId: string,
  tokenId: string,
): EncryptedSuccessor {
  const key = keys.successorKeyById.get(keys.activeSuccessorKid);
  if (key === undefined) {
    throw new Error('Active successor key is not loaded');
  }

  const nonce = randomBytes(NONCE_BYTES);
  const aad = buildSuccessorAad(sessionId, tokenId, key.kid);
  const cipher = createCipheriv('aes-256-gcm', key.key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  return { ciphertext, nonce, keyId: key.kid };
}

/**
 * Decrypts a stored successor. Returns `undefined` when the key is unknown, the
 * nonce length is wrong, or authentication fails — the caller treats that as
 * `refresh_unavailable` and does NOT auto-revoke the session family.
 */
export function decryptSuccessor(
  keys: AuthKeys,
  ciphertext: Buffer,
  nonce: Buffer,
  keyId: string,
  sessionId: string,
  tokenId: string,
): string | undefined {
  const key = keys.successorKeyById.get(keyId);
  if (
    key === undefined ||
    nonce.length !== NONCE_BYTES ||
    ciphertext.length <= TAG_BYTES
  ) {
    return undefined;
  }

  try {
    const tag = ciphertext.subarray(ciphertext.length - TAG_BYTES);
    const data = ciphertext.subarray(0, ciphertext.length - TAG_BYTES);
    const aad = buildSuccessorAad(sessionId, tokenId, keyId);

    const decipher = createDecipheriv('aes-256-gcm', key.key, nonce);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}
