/**
 * Trusted identity resolution for existing sessions.
 *
 * The SECURITY DEFINER lookup functions expose only a user/session tuple after
 * the required signed or bearer proof has been checked. The returned identity
 * is then bound to the same PostgreSQL transaction through the existing
 * transaction-bound HMAC RLS context.
 */
import type { Pool, PoolClient } from 'pg';
import type { RlsContextSigningKey } from '../db/rlsContext';
import { installRlsContext } from '../db/rlsContext';

export interface SessionIdentity {
  readonly sessionId: string;
  readonly userId: string;
  readonly telegramUserId: string;
}

export type SessionContextWork<T> = (
  client: PoolClient,
  identity: SessionIdentity,
) => Promise<T>;

export class SessionContextError extends Error {
  public override readonly name = 'SessionContextError';
  public readonly statusCode = 401;
  public readonly code = 'UNAUTHENTICATED';

  public constructor() {
    super('Authentication required');
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TELEGRAM_ID_PATTERN = /^[1-9][0-9]{0,18}$/;

async function withResolvedIdentity<T>(
  pool: Pool,
  signingKey: RlsContextSigningKey,
  resolve: (client: PoolClient) => Promise<SessionIdentity | undefined>,
  work: SessionContextWork<T>,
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

    const identity = await resolve(client);
    if (
      identity === undefined ||
      !UUID_PATTERN.test(identity.sessionId) ||
      !UUID_PATTERN.test(identity.userId) ||
      !TELEGRAM_ID_PATTERN.test(identity.telegramUserId)
    ) {
      throw new SessionContextError();
    }

    await installRlsContext(
      client,
      identity.userId,
      identity.telegramUserId,
      signingKey,
    );
    const result = await work(client, identity);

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

/** Resolves Telegram identity from a signed access-token user/session pair. */
export function withAccessRlsContext<T>(
  pool: Pool,
  userId: string,
  sessionId: string,
  signingKey: RlsContextSigningKey,
  work: SessionContextWork<T>,
): Promise<T> {
  return withResolvedIdentity(
    pool,
    signingKey,
    async (client) => {
      const result = await client.query<{ telegram_user_id: string | null }>(
        'SELECT app_security.resolve_access_telegram_id($1::uuid, $2::uuid)::text AS telegram_user_id',
        [userId, sessionId],
      );
      const telegramUserId = result.rows[0]?.telegram_user_id;
      if (telegramUserId === null || telegramUserId === undefined) return undefined;
      return { userId, sessionId, telegramUserId };
    },
    work,
  );
}

/** Resolves a refresh session only when both independent cookies match. */
export function withRefreshRlsContext<T>(
  pool: Pool,
  tokenHash: Buffer,
  bindingHash: Buffer,
  signingKey: RlsContextSigningKey,
  work: SessionContextWork<T>,
): Promise<T> {
  return withResolvedIdentity(
    pool,
    signingKey,
    async (client) => {
      const result = await client.query<{
        session_id: string;
        user_id: string;
        telegram_user_id: string;
      }>(
        'SELECT session_id::text, user_id::text, telegram_user_id::text ' +
        'FROM app_security.lookup_refresh_session($1, $2)',
        [tokenHash, bindingHash],
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      return {
        sessionId: row.session_id,
        userId: row.user_id,
        telegramUserId: row.telegram_user_id,
      };
    },
    work,
  );
}

/** Resolves an initial-login recovery session only after both proof hashes match. */
export function withLoginRecoveryRlsContext<T>(
  pool: Pool,
  fingerprint: string,
  idempotencyKeyHash: Buffer,
  recoverySecretHash: Buffer,
  signingKey: RlsContextSigningKey,
  work: SessionContextWork<T>,
): Promise<T> {
  return withResolvedIdentity(
    pool,
    signingKey,
    async (client) => {
      const result = await client.query<{
        session_id: string;
        user_id: string;
        telegram_user_id: string;
      }>(
        'SELECT session_id::text, user_id::text, telegram_user_id::text ' +
        'FROM app_security.lookup_login_recovery_session($1, $2, $3)',
        [fingerprint, idempotencyKeyHash, recoverySecretHash],
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      return {
        sessionId: row.session_id,
        userId: row.user_id,
        telegramUserId: row.telegram_user_id,
      };
    },
    work,
  );
}
