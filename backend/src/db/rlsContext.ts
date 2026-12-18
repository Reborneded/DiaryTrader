/**
 * Signed PostgreSQL transaction identity context.
 *
 * The caller must supply the verified Telegram ID and its internal user UUID
 * from a trusted authentication result, then use withRlsContext so context
 * installation and all tenant queries share one explicit transaction and one
 * checked-out PoolClient. No custom GUC is used as an identity source.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export const RLS_CONTEXT_AUDIENCE = 'diarytrader:postgres-rls-context:v1';

export interface RlsContextSigningKey {
  readonly keyId: string;
  readonly secret: Buffer;
}

export type RlsContextWork<T> = (client: PoolClient) => Promise<T>;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const TRANSACTION_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const TELEGRAM_ID_PATTERN = /^[1-9][0-9]{0,18}$/;
const MAX_POSTGRES_BIGINT = 9223372036854775807n;
const SIGNATURE_BYTES = 32;

/** Creates the exact canonical byte sequence also constructed by PostgreSQL. */
export function buildRlsContextPayload(input: {
  keyId: string;
  audience: string;
  telegramUserId: string;
  userId: string;
  backendPid: number;
  transactionId: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}): Buffer {
  const {
    keyId,
    audience,
    telegramUserId,
    userId,
    backendPid,
    transactionId,
    issuedAt,
    expiresAt,
    nonce,
  } = input;

  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error('Invalid RLS context key id');
  }
  if (audience !== RLS_CONTEXT_AUDIENCE) {
    throw new Error('Invalid RLS context audience');
  }
  if (!TELEGRAM_ID_PATTERN.test(telegramUserId) || BigInt(telegramUserId) > MAX_POSTGRES_BIGINT) {
    throw new Error('Invalid Telegram user ID');
  }
  if (!UUID_PATTERN.test(userId) || !UUID_PATTERN.test(nonce)) {
    throw new Error('Invalid RLS context UUID');
  }
  if (!Number.isSafeInteger(backendPid) || backendPid <= 0) {
    throw new Error('Invalid PostgreSQL backend PID');
  }
  if (!TRANSACTION_ID_PATTERN.test(transactionId)) {
    throw new Error('Invalid PostgreSQL transaction ID');
  }
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
    throw new Error('Invalid RLS context timestamp');
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt || expiresAt - issuedAt > 30) {
    throw new Error('Invalid RLS context expiry');
  }

  return Buffer.from(
    [
      'diarytrader-rls-context',
      'v1',
      audience,
      keyId,
      telegramUserId,
      userId.toLowerCase(),
      String(backendPid),
      transactionId,
      String(issuedAt),
      String(expiresAt),
      nonce.toLowerCase(),
    ].join('|'),
    'utf8',
  );
}

/** Installs a signed identity on the current transaction. */
export async function installRlsContext(
  client: PoolClient,
  userId: string,
  telegramUserId: string,
  signingKey: RlsContextSigningKey,
): Promise<void> {
  if (signingKey.secret.length !== SIGNATURE_BYTES) {
    throw new Error('RLS context signing key must contain exactly 32 bytes');
  }

  const context = await client.query<{
    backend_pid: number;
    transaction_id: string;
  }>(
    'SELECT pg_backend_pid() AS backend_pid, pg_current_xact_id()::text AS transaction_id',
  );
  const row = context.rows[0];
  if (row === undefined) {
    throw new Error('PostgreSQL did not return the current transaction identity');
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + 30;
  const nonce = randomUUID();
  const payload = buildRlsContextPayload({
    keyId: signingKey.keyId,
    audience: RLS_CONTEXT_AUDIENCE,
    telegramUserId,
    userId,
    backendPid: row.backend_pid,
    transactionId: row.transaction_id,
    issuedAt,
    expiresAt,
    nonce,
  });
  const signature = createHmac('sha256', signingKey.secret).update(payload).digest();

  await client.query(
    'SELECT app_security.set_user_context($1::text, $2::uuid, $3::bigint, $4::integer, $5::xid8, $6::bigint, $7::bigint, $8::text, $9::uuid, $10::bytea)',
    [
      signingKey.keyId,
      userId.toLowerCase(),
      telegramUserId,
      row.backend_pid,
      row.transaction_id,
      issuedAt,
      expiresAt,
      RLS_CONTEXT_AUDIENCE,
      nonce,
      signature,
    ],
  );
}

/**
 * Runs all work for one authenticated principal on a single checked-out
 * connection and explicit transaction. userId and telegramUserId must both
 * come from trusted authentication, never request-controlled fields. A
 * connection with uncertain COMMIT/ROLLBACK state is destroyed instead of
 * returned to the pool.
 */
export async function withRlsContext<T>(
  pool: Pool,
  userId: string,
  telegramUserId: string,
  signingKey: RlsContextSigningKey,
  work: RlsContextWork<T>,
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

    await installRlsContext(client, userId, telegramUserId, signingKey);
    const result = await work(client);

    commitAttempted = true;
    await client.query('COMMIT');
    transactionStarted = false;
    return result;
  } catch (error) {
    if (commitAttempted) {
      // A failed COMMIT has an uncertain outcome. Never reuse this session.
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
