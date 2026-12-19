import { createHmac } from 'node:crypto';
import type { Pool } from 'pg';

const POLICY_KEY_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;
const HASH_DOMAIN = Buffer.from('DiaryTrader/rate-limit/v1\0', 'utf8');

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export class RateLimitExceededError extends Error {
  public override readonly name = 'RateLimitExceededError';
  public readonly statusCode = 429;
  public readonly code = 'RATE_LIMITED';
  public readonly retryAfterSeconds: number;

  public constructor(retryAfterSeconds: number) {
    super('Too many requests');
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Produces a policy-scoped HMAC identifier. Raw IPs, tokens, session IDs and
 * initData values must never be passed to PostgreSQL or written to logs.
 */
export function hashRateLimitIdentifier(
  secret: Buffer,
  policyKey: string,
  identifier: string,
): Buffer {
  if (secret.length !== 32) {
    throw new TypeError('Rate-limit HMAC key must contain exactly 32 bytes');
  }
  if (!POLICY_KEY_PATTERN.test(policyKey)) {
    throw new TypeError('Invalid rate-limit policy key');
  }
  if (identifier.length === 0 || Buffer.byteLength(identifier, 'utf8') > 1024) {
    throw new TypeError('Invalid rate-limit identifier');
  }

  const policy = Buffer.from(policyKey, 'utf8');
  const value = Buffer.from(identifier, 'utf8');
  const policyLength = Buffer.allocUnsafe(4);
  const valueLength = Buffer.allocUnsafe(4);
  policyLength.writeUInt32BE(policy.length);
  valueLength.writeUInt32BE(value.length);

  return createHmac('sha256', secret)
    .update(HASH_DOMAIN)
    .update(policyLength)
    .update(policy)
    .update(valueLength)
    .update(value)
    .digest();
}

/** Consumes one request from the shared PostgreSQL fixed-window counter. */
export async function consumeRateLimit(
  pool: Pool,
  policyKey: string,
  bucketHash: Buffer,
): Promise<RateLimitDecision> {
  if (!POLICY_KEY_PATTERN.test(policyKey)) {
    throw new TypeError('Invalid rate-limit policy key');
  }
  if (bucketHash.length !== 32) {
    throw new TypeError('Rate-limit bucket hash must contain exactly 32 bytes');
  }

  const result = await pool.query<{
    allowed: boolean;
    remaining: number;
    retry_after_seconds: number;
  }>(
    'SELECT allowed, remaining, retry_after_seconds ' +
      'FROM app_rate_limit.consume($1, $2)',
    [policyKey, bucketHash],
  );

  const row = result.rows[0];
  if (
    result.rowCount !== 1 ||
    row === undefined ||
    typeof row.allowed !== 'boolean' ||
    !Number.isInteger(row.remaining) ||
    row.remaining < 0 ||
    !Number.isInteger(row.retry_after_seconds) ||
    row.retry_after_seconds < 1
  ) {
    throw new Error('PostgreSQL returned an invalid rate-limit decision');
  }

  return {
    allowed: row.allowed,
    remaining: row.remaining,
    retryAfterSeconds: row.retry_after_seconds,
  };
}

/** Throws a transport-neutral error when a shared policy rejects the request. */
export function enforceRateLimit(decision: RateLimitDecision): void {
  if (!decision.allowed) {
    throw new RateLimitExceededError(decision.retryAfterSeconds);
  }
}
