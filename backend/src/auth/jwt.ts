/**
 * Access-token (JWT) operations.
 *
 * Algorithm: ES256 (P-256). Claims: iss, aud, sub (user id), sid (session id),
 * jti, iat, exp. The token is memory-only on the client and never persisted.
 *
 * Verification resolves the key by the token's `kid` header, so a rotated key
 * can be introduced without invalidating tokens signed by an older, still
 * published key. The private half of an old key is not needed for verification.
 */

import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type { JWK } from 'jose';
import type { AuthConfig } from '../config/env';
import type { AuthKeys } from './keys';
import { ACCESS_TOKEN_TTL_SECONDS } from './constants';

export interface AccessTokenClaims {
  /** User id (UUID). */
  readonly sub: string;
  /** Session id (UUID). */
  readonly sid: string;
}

export interface Jwks {
  readonly keys: readonly JWK[];
}

/** Signs a short-lived access token with the active signing key. */
export async function signAccessToken(
  keys: AuthKeys,
  config: AuthConfig,
  claims: AccessTokenClaims,
): Promise<string> {
  const key = keys.jwtKeyById.get(keys.activeJwtKid);
  if (key === undefined || key.privateKey === undefined) {
    throw new Error('Active JWT signing key is not loaded');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);

  return new SignJWT({ sid: claims.sid })
    .setProtectedHeader({ alg: 'ES256', kid: key.kid })
    .setIssuer(config.jwtIssuer)
    .setAudience(config.jwtAudience)
    .setSubject(claims.sub)
    .setJti(randomUUID())
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + ACCESS_TOKEN_TTL_SECONDS)
    .sign(key.privateKey);
}

/**
 * Verifies an access token and returns its claims.
 * Throws when the signature, issuer, audience, algorithm or expiry is invalid.
 */
export async function verifyAccessToken(
  keys: AuthKeys,
  config: AuthConfig,
  token: string,
): Promise<AccessTokenClaims> {
  const { payload } = await jwtVerify(
    token,
    (protectedHeader) => {
      const key = keys.jwtKeyById.get(protectedHeader.kid ?? '');
      if (key === undefined) {
        throw new Error('Unknown JWT key id');
      }
      return key.publicKey;
    },
    {
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      algorithms: ['ES256'],
    },
  );

  const sub = typeof payload.sub === 'string' ? payload.sub : undefined;
  const sid = typeof payload.sid === 'string' ? payload.sid : undefined;
  if (sub === undefined || sid === undefined) {
    throw new Error('Access token is missing required claims');
  }

  return { sub, sid };
}

/** Builds the public JWKS document from the loaded JWT keys. */
export function buildJwks(keys: AuthKeys): Jwks {
  return { keys: keys.jwtKeys.map((key) => key.publicJwk) };
}
