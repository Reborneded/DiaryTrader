/**
 * HTTP adapter for the shared PostgreSQL rate limiter.
 *
 * Call once per applicable policy at the beginning of each route, before
 * expensive cryptography or state-changing work. Database errors fail closed.
 * Identifiers are HMACed before PostgreSQL sees them.
 */
import type { IncomingMessage } from 'node:http';
import type { AppDependencies } from '../app';
import {
  consumeRateLimit,
  enforceRateLimit,
  hashRateLimitIdentifier,
} from '../auth/rateLimiter';
import { readSingleHeader } from './authSecurity';
import { resolveClientAddress } from '../lib/clientAddress';

function rateLimitKey(deps: AppDependencies): Buffer {
  const encoded = deps.config.auth?.rateLimitHmacKeyBase64;
  if (encoded === undefined) {
    throw new Error('Rate limiting requires authentication key configuration');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) {
    throw new Error('Rate-limit HMAC key is invalid');
  }
  return key;
}

export async function enforceIdentifierRateLimit(
  deps: AppDependencies,
  policyKey: string,
  identifier: string,
): Promise<void> {
  const digest = hashRateLimitIdentifier(rateLimitKey(deps), policyKey, identifier);
  const decision = await consumeRateLimit(deps.db.pool, policyKey, digest);
  enforceRateLimit(decision);
}

export async function enforceIpRateLimit(
  req: IncomingMessage,
  deps: AppDependencies,
  policyKey: string,
): Promise<void> {
  const auth = deps.config.auth;
  if (auth === undefined) {
    throw new Error('Rate limiting requires authentication configuration');
  }

  const forwardedFor = readSingleHeader(req, 'x-forwarded-for');
  const address = resolveClientAddress(
    req.socket.remoteAddress,
    forwardedFor === undefined ? [] : [forwardedFor],
    auth.trustedProxyCidrs,
  );
  await enforceIdentifierRateLimit(deps, policyKey, address);
}
