/**
 * Key material loading and validation (S2).
 *
 * Four independent key sets are used:
 *  - ES256 (P-256) JWT keys — sign/verify access tokens (via `jose`);
 *  - AES-256-GCM "successor" keys — encrypt a refresh successor;
 *  - a separate 32-byte probe key — sign the cookie-probe cookie.
 *  - a separate 32-byte HMAC key — sign transaction-bound PostgreSQL RLS context.
 *
 * All key material comes exclusively from explicit environment configuration.
 * Nothing is generated implicitly. Invalid or unusable keys abort startup with
 * a clear, secret-free error (fail-closed).
 *
 * Hardening:
 *  - every configured JWT public key is imported as EC P-256;
 *  - any configured private/public pair is verified to MATCH, and the active
 *    signing key is required to have its private half;
 *  - `kid`s must be unique across each key set;
 *  - Base64 key material is validated strictly (charset, canonical encoding and
 *    exact decoded length) instead of relying on `Buffer`'s lenient decoder.
 */

import { importPKCS8, importSPKI, exportJWK } from 'jose';
import type { JWK, KeyLike } from 'jose';
import type { AuthConfig } from '../config/env';
import type { RlsContextSigningKey } from '../db/rlsContext';

export interface JwtKeyMaterial {
  readonly kid: string;
  readonly privateKey?: KeyLike;
  readonly publicKey: KeyLike;
  readonly publicJwk: JWK;
}

export interface SuccessorKeyMaterial {
  readonly kid: string;
  /** 32-byte AES-256 key. */
  readonly key: Buffer;
}

export interface LoginEscrowKeyMaterial {
  readonly kid: string;
  /** 32-byte AES-256-GCM key, never reused for successor encryption. */
  readonly key: Buffer;
}

export interface AuthKeys {
  readonly jwtKeys: readonly JwtKeyMaterial[];
  readonly jwtKeyById: ReadonlyMap<string, JwtKeyMaterial>;
  readonly activeJwtKid: string;
  readonly successorKeys: readonly SuccessorKeyMaterial[];
  readonly successorKeyById: ReadonlyMap<string, SuccessorKeyMaterial>;
  readonly activeSuccessorKid: string;
  readonly loginEscrowKeys: readonly LoginEscrowKeyMaterial[];
  readonly loginEscrowKeyById: ReadonlyMap<string, LoginEscrowKeyMaterial>;
  readonly activeLoginEscrowKid: string;
  readonly initDataFingerprintKey: Buffer;
  readonly csrfSigningKeyId: string;
  readonly csrfSigningKey: Buffer;
  readonly rateLimitHmacKey: Buffer;
  readonly probeKey: Buffer;
  readonly rlsContextKey: RlsContextSigningKey;
}

export class AuthKeyError extends Error {
  public override readonly name = 'AuthKeyError';
}

/**
 * Strictly decodes a Base64 string. Returns `undefined` when the input contains
 * non-Base64 characters or does not round-trip to the same canonical encoding.
 */
export function decodeBase64Strict(value: string): Buffer | undefined {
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

async function loadJwtKey(
  kid: string,
  privateKeyPem: string | undefined,
  publicKeyPem: string,
  requirePrivateKey: boolean,
): Promise<JwtKeyMaterial> {
  let publicKey: KeyLike;
  try {
    publicKey = await importSPKI(publicKeyPem, 'ES256');
  } catch {
    throw new AuthKeyError(`JWT public key "${kid}" is not a valid ES256 (P-256) key`);
  }

  const publicJwk = await exportJWK(publicKey);
  if (publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256') {
    throw new AuthKeyError(`JWT key "${kid}" must be an EC P-256 key`);
  }

  let privateKey: KeyLike | undefined;
  if (privateKeyPem !== undefined && privateKeyPem.trim() !== '') {
    try {
      privateKey = await importPKCS8(privateKeyPem, 'ES256');
    } catch {
      throw new AuthKeyError(`JWT private key "${kid}" is not a valid ES256 (P-256) key`);
    }

    // Verify that any configured private and public halves belong together.
    const derivedJwk = await exportJWK(privateKey);
    if (derivedJwk.x !== publicJwk.x || derivedJwk.y !== publicJwk.y) {
      throw new AuthKeyError(`JWT key "${kid}" private/public key pair does not match`);
    }
  }

  if (requirePrivateKey && privateKey === undefined) {
    throw new AuthKeyError(`The active JWT key "${kid}" must include its private key`);
  }

  return {
    kid,
    ...(privateKey === undefined ? {} : { privateKey }),
    publicKey,
    publicJwk: { ...publicJwk, kid, use: 'sig', alg: 'ES256' },
  };
}

/**
 * Loads and validates all key material from the auth configuration.
 * Throws {@link AuthKeyError} when any key is missing or unusable.
 */
export async function loadAuthKeys(config: AuthConfig): Promise<AuthKeys> {
  if (config.jwtKeys.length === 0) {
    throw new AuthKeyError('At least one JWT key is required');
  }
  if (config.refreshSuccessorKeys.length === 0) {
    throw new AuthKeyError('At least one refresh successor key is required');
  }
  if (!config.jwtKeys.some((key) => key.kid === config.jwtActiveKid)) {
    throw new AuthKeyError('The active JWT key is not loaded');
  }

  const jwtKeys: JwtKeyMaterial[] = [];
  for (const key of config.jwtKeys) {
    jwtKeys.push(
      await loadJwtKey(
        key.kid,
        key.privateKeyPem,
        key.publicKeyPem,
        key.kid === config.jwtActiveKid,
      ),
    );
  }

  const jwtKeyById = new Map(jwtKeys.map((key) => [key.kid, key] as const));
  if (jwtKeyById.size !== jwtKeys.length) {
    throw new AuthKeyError('JWT key ids must be unique');
  }

  const successorKeys: SuccessorKeyMaterial[] = config.refreshSuccessorKeys.map((key) => {
    const decoded = decodeBase64Strict(key.keyBase64);
    if (decoded === undefined || decoded.length !== 32) {
      throw new AuthKeyError(`Refresh successor key "${key.kid}" must be a 32-byte AES-256 key`);
    }
    return { kid: key.kid, key: decoded };
  });

  const successorKeyById = new Map(successorKeys.map((key) => [key.kid, key] as const));
  if (successorKeyById.size !== successorKeys.length) {
    throw new AuthKeyError('Refresh successor key ids must be unique');
  }

  if (config.loginEscrowKeys.length === 0) throw new AuthKeyError('At least one login escrow key is required');
  const loginEscrowKeys: LoginEscrowKeyMaterial[] = config.loginEscrowKeys.map((key) => {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(key.kid)) throw new AuthKeyError('Login escrow key id has an invalid format');
    const decoded = decodeBase64Strict(key.keyBase64);
    if (decoded === undefined || decoded.length !== 32) {
      throw new AuthKeyError('Login escrow key ' + key.kid + ' must be a 32-byte AES-256 key');
    }
    return { kid: key.kid, key: decoded };
  });
  const loginEscrowKeyById = new Map(loginEscrowKeys.map((key) => [key.kid, key] as const));
  if (loginEscrowKeyById.size !== loginEscrowKeys.length) throw new AuthKeyError('Login escrow key ids must be unique');
  const activeLoginEscrow = loginEscrowKeys[0] as LoginEscrowKeyMaterial;
  const initDataFingerprintKey = decodeBase64Strict(config.initDataFingerprintKeyBase64);
  if (initDataFingerprintKey === undefined || initDataFingerprintKey.length !== 32) throw new AuthKeyError('INITDATA_FINGERPRINT_KEY_BASE64 must be a 32-byte key');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(config.csrfSigningKeyId)) throw new AuthKeyError('CSRF_SIGNING_KEY_ID has an invalid format');
  const csrfSigningKey = decodeBase64Strict(config.csrfSigningKeyBase64);
  if (csrfSigningKey === undefined || csrfSigningKey.length !== 32) throw new AuthKeyError('CSRF_SIGNING_KEY_BASE64 must be a 32-byte key');

  const rateLimitHmacKey = decodeBase64Strict(config.rateLimitHmacKeyBase64);
  if (rateLimitHmacKey === undefined || rateLimitHmacKey.length !== 32) {
    throw new AuthKeyError('RATE_LIMIT_HMAC_KEY_BASE64 must be a 32-byte key');
  }

  const probeKey = decodeBase64Strict(config.probeKeyBase64);
  if (probeKey === undefined || probeKey.length !== 32) {
    throw new AuthKeyError('PROBE_COOKIE_KEY_BASE64 must be a 32-byte key');
  }

  if (!/^[A-Za-z0-9._-]{1,64}$/.test(config.rlsContextKeyId)) {
    throw new AuthKeyError('RLS_CONTEXT_HMAC_KEY_ID has an invalid format');
  }

  const rlsContextSecret = decodeBase64Strict(config.rlsContextKeyBase64);
  if (rlsContextSecret === undefined || rlsContextSecret.length !== 32) {
    throw new AuthKeyError('RLS_CONTEXT_HMAC_KEY_BASE64 must be a 32-byte key');
  }

  const activeJwtKid = config.jwtActiveKid;
  if (!jwtKeyById.has(activeJwtKid)) {
    throw new AuthKeyError('The active JWT key is not loaded');
  }

  const activeSuccessor = successorKeys[0] as SuccessorKeyMaterial;

  return {
    jwtKeys,
    jwtKeyById,
    activeJwtKid,
    successorKeys,
    successorKeyById,
    activeSuccessorKid: activeSuccessor.kid,
    loginEscrowKeys,
    loginEscrowKeyById,
    activeLoginEscrowKid: activeLoginEscrow.kid,
    initDataFingerprintKey,
    csrfSigningKeyId: config.csrfSigningKeyId,
    csrfSigningKey,
    rateLimitHmacKey,
    probeKey,
    rlsContextKey: { keyId: config.rlsContextKeyId, secret: rlsContextSecret },
  };
}
