/**
 * Trusted Telegram identity bootstrap.
 *
 * Only a VerifiedInitData result may be passed here. The database never
 * accepts an unsigned Telegram ID as a user-selection instruction: this module
 * signs a short-lived assertion bound to the current PostgreSQL transaction.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { VerifiedInitData } from './telegramInitData';
import type { RlsContextSigningKey } from '../db/rlsContext';
import { installRlsContext } from '../db/rlsContext';

export const TELEGRAM_BOOTSTRAP_AUDIENCE = 'diarytrader:telegram-bootstrap:v1';
const TELEGRAM_ID_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_POSTGRES_BIGINT = 9223372036854775807n;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface TelegramBootstrapAssertion {
  readonly keyId: string;
  readonly telegramUserId: string;
  readonly backendPid: number;
  readonly transactionId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly audience: string;
  readonly requestId: string;
}

export function buildTelegramBootstrapPayload(input: TelegramBootstrapAssertion): Buffer {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(input.keyId)) {
    throw new Error('Invalid Telegram bootstrap key id');
  }
  if (input.audience !== TELEGRAM_BOOTSTRAP_AUDIENCE) {
    throw new Error('Invalid Telegram bootstrap audience');
  }
  if (
    !TELEGRAM_ID_PATTERN.test(input.telegramUserId) ||
    BigInt(input.telegramUserId) > MAX_POSTGRES_BIGINT
  ) {
    throw new Error('Invalid Telegram user ID');
  }
  if (!Number.isSafeInteger(input.backendPid) || input.backendPid <= 0) {
    throw new Error('Invalid PostgreSQL backend PID');
  }
  if (!/^[1-9][0-9]{0,19}$/.test(input.transactionId)) {
    throw new Error('Invalid PostgreSQL transaction ID');
  }
  if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt <= 0) {
    throw new Error('Invalid Telegram bootstrap timestamp');
  }
  if (
    !Number.isSafeInteger(input.expiresAt) ||
    input.expiresAt <= input.issuedAt ||
    input.expiresAt - input.issuedAt > 30
  ) {
    throw new Error('Invalid Telegram bootstrap expiry');
  }
  if (!UUID_PATTERN.test(input.requestId)) {
    throw new Error('Invalid Telegram bootstrap request ID');
  }

  return Buffer.from(
    [
      'diarytrader-telegram-bootstrap',
      'v1',
      input.audience,
      input.keyId,
      input.telegramUserId,
      String(input.backendPid),
      input.transactionId,
      String(input.issuedAt),
      String(input.expiresAt),
      input.requestId.toLowerCase(),
    ].join('|'),
    'utf8',
  );
}

/** Resolves or creates the internal UUID inside an already-open transaction. */
export async function resolveTelegramUser(
  client: PoolClient,
  verified: VerifiedInitData,
  signingKey: RlsContextSigningKey,
): Promise<string> {
  if (signingKey.secret.length !== 32) {
    throw new Error('RLS context signing key must contain exactly 32 bytes');
  }

  const identity = await client.query<{
    backend_pid: number;
    transaction_id: string;
  }>(
    'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
  );
  const row = identity.rows[0];
  if (row === undefined) {
    throw new Error('PostgreSQL did not return the current transaction identity');
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const assertion: TelegramBootstrapAssertion = {
    keyId: signingKey.keyId,
    telegramUserId: verified.user.id,
    backendPid: row.backend_pid,
    transactionId: row.transaction_id,
    issuedAt,
    expiresAt: issuedAt + 30,
    audience: TELEGRAM_BOOTSTRAP_AUDIENCE,
    requestId: randomUUID(),
  };
  const signature = createHmac('sha256', signingKey.secret)
    .update(buildTelegramBootstrapPayload(assertion))
    .digest();

  const result = await client.query<{ user_id: string }>(
    'SELECT app_security.resolve_telegram_user($1::text, $2::bigint, $3::integer, $4::xid8, $5::bigint, $6::bigint, $7::text, $8::uuid, $9::bytea)::text AS user_id',
    [
      assertion.keyId,
      assertion.telegramUserId,
      assertion.backendPid,
      assertion.transactionId,
      assertion.issuedAt,
      assertion.expiresAt,
      assertion.audience,
      assertion.requestId,
      signature,
    ],
  );
  const userId = result.rows[0]?.user_id;
  if (userId === undefined) {
    throw new Error('Telegram identity resolution returned no user');
  }
  return userId;
}

/**
 * Resolves the verified Telegram identity and installs the private RLS context
 * on the same connection/transaction before running tenant-scoped work.
 */
export async function withTelegramRlsContext<T>(
  pool: Pool,
  verified: VerifiedInitData,
  signingKey: RlsContextSigningKey,
  work: (client: PoolClient, userId: string) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let transactionStarted = false;
  let commitAttempted = false;
  let destroyClient = false;

  try {
    try {
      await client.query('BEGIN');
      transactionStarted = true;
    } catch (error) {
      destroyClient = true;
      throw error;
    }

    const userId = await resolveTelegramUser(client, verified, signingKey);
    await installRlsContext(client, userId, verified.user.id, signingKey);
    const result = await work(client, userId);

    commitAttempted = true;
    await client.query('COMMIT');
    transactionStarted = false;
    return result;
  } catch (error) {
    if (commitAttempted) {
      destroyClient = true;
    } else if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
        transactionStarted = false;
      } catch {
        destroyClient = true;
      }
    }
    throw error;
  } finally {
    client.release(destroyClient ? true : undefined);
  }
}


export interface LoginRecoveryIdentity {
  readonly sessionId: string;
  readonly userId: string;
  readonly telegramUserId: string;
  readonly initialRefreshTokenId: string;
}

export type TelegramLoginContextOutcome<T> =
  | { readonly kind: 'created'; readonly value: T }
  | { readonly kind: 'recovered'; readonly value: T };

/**
 * Atomically claims a verified initData fingerprint before creating a user or
 * session. A conflicting request can recover the same initial credential pair
 * only when both independent client proof hashes still match and the original
 * refresh token has not yet been rotated.
 */
export async function withTelegramLoginContext<T>(
  pool: Pool,
  verified: VerifiedInitData,
  signingKey: RlsContextSigningKey,
  fingerprint: string,
  idempotencyKeyHash: Buffer,
  recoverySecretHash: Buffer,
  create: (client: PoolClient, userId: string) => Promise<T>,
  recover: (client: PoolClient, identity: LoginRecoveryIdentity) => Promise<T>,
): Promise<TelegramLoginContextOutcome<T>> {
  if (
    !/^[0-9a-f]{64}$/.test(fingerprint) ||
    idempotencyKeyHash.length !== 32 ||
    recoverySecretHash.length !== 32
  ) {
    throw new Error('Invalid Telegram login recovery context');
  }

  const client = await pool.connect();
  let transactionStarted = false;
  let commitAttempted = false;
  let destroyClient = false;

  try {
    try {
      await client.query('BEGIN');
      transactionStarted = true;
    } catch (error) {
      destroyClient = true;
      throw error;
    }

    await client.query(
      "SELECT set_config('app.bootstrap_initdata_fingerprint', $1, true)",
      [fingerprint],
    );

    const claim = await client.query(
      "INSERT INTO app.auth_initdata_replays " +
      "(fingerprint, idempotency_key_hash, recovery_secret_hash, status, expires_at) " +
      "VALUES ($1, $2, $3, 'pending', LEAST(statement_timestamp() + interval '5 minutes', to_timestamp($4::double precision))) " +
      'ON CONFLICT (fingerprint) DO NOTHING RETURNING fingerprint',
      [
        fingerprint,
        idempotencyKeyHash,
        recoverySecretHash,
        verified.authDate + 300,
      ],
    );

    if (claim.rowCount === 1) {
      const userId = await resolveTelegramUser(client, verified, signingKey);
      await installRlsContext(client, userId, verified.user.id, signingKey);
      const value = await create(client, userId);

      commitAttempted = true;
      await client.query('COMMIT');
      transactionStarted = false;
      return { kind: 'created', value };
    }

    // Non-locking candidate discovery only. The callback then locks session,
    // refresh-token row, and replay row in the global order.
    const candidateResult = await client.query<{
      session_id: string;
      initial_refresh_token_id: string;
    }>(
      'SELECT session_id::text, initial_refresh_token_id::text ' +
      'FROM app.auth_initdata_replays WHERE fingerprint = $1',
      [fingerprint],
    );
    const candidate = candidateResult.rows[0];
    if (candidate === undefined) {
      throw new Error('Authentication required');
    }

    const identityResult = await client.query<{
      session_id: string;
      user_id: string;
      telegram_user_id: string;
    }>(
      'SELECT session_id::text, user_id::text, telegram_user_id::text ' +
      'FROM app_security.lookup_login_recovery_session($1, $2, $3)',
      [fingerprint, idempotencyKeyHash, recoverySecretHash],
    );
    const resolved = identityResult.rows[0];
    if (resolved === undefined || resolved.session_id !== candidate.session_id) {
      throw new Error('Authentication required');
    }

    const identity: LoginRecoveryIdentity = {
      sessionId: resolved.session_id,
      userId: resolved.user_id,
      telegramUserId: resolved.telegram_user_id,
      initialRefreshTokenId: candidate.initial_refresh_token_id,
    };
    await installRlsContext(
      client,
      identity.userId,
      identity.telegramUserId,
      signingKey,
    );
    const value = await recover(client, identity);

    commitAttempted = true;
    await client.query('COMMIT');
    transactionStarted = false;
    return { kind: 'recovered', value };
  } catch (error) {
    if (commitAttempted) {
      destroyClient = true;
    } else if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
        transactionStarted = false;
      } catch {
        destroyClient = true;
      }
    }
    throw error;
  } finally {
    client.release(destroyClient ? true : undefined);
  }
}
