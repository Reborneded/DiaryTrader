/**
 * PostgreSQL-backed session lifecycle.
 *
 * Every method runs inside an already established transaction-bound RLS
 * context. Callers must use withTelegramRlsContext for login, withRefreshRlsContext
 * for refresh, and withAccessRlsContext for access-token logout.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthKeys } from './keys';
import {
  createSessionCsrfToken,
  verifyAnonymousCsrfPair,
  verifySessionCsrfPair,
} from './csrf';
import { decryptLoginEscrow, encryptLoginEscrow } from './loginEscrowCrypto';
import {
  decryptSuccessor,
  encryptSuccessor,
} from './successorCrypto';
import {
  constantTimeEqual,
  generateRefreshBindingValue,
  generateRefreshToken,
  hashRefreshBinding,
  hashRefreshToken,
} from './tokens';
import {
  REFRESH_ROTATION_WINDOW_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  SESSION_ABSOLUTE_TTL_SECONDS,
  SESSION_IDLE_TTL_SECONDS,
} from './constants';
import type { SessionIdentity } from './sessionContext';

export class SessionAuthError extends Error {
  public override readonly name = 'SessionAuthError';
  public readonly statusCode = 401;
  public readonly code = 'UNAUTHENTICATED';

  public constructor() {
    super('Authentication required');
  }
}

export class SessionCsrfError extends Error {
  public override readonly name = 'SessionCsrfError';
  public readonly statusCode = 403;
  public readonly code = 'CSRF_INVALID';

  public constructor() {
    super('Request verification failed');
  }
}

export interface CreatedSession {
  readonly sessionId: string;
  readonly refreshToken: string;
  readonly bindingValue: string;
  readonly csrfToken: string;
  readonly refreshExpiresAt: Date;
  readonly bindingExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

export type RefreshOutcome =
  | {
      readonly kind: 'success';
      readonly refreshToken: string;
      readonly bindingValue: string;
      readonly csrfToken: string;
      readonly refreshExpiresAt: Date;
      readonly bindingExpiresAt: Date;
      readonly absoluteExpiresAt: Date;
      readonly rotated: boolean;
    }
  | { readonly kind: 'revoked' };

interface SessionRow {
  id: string;
  user_id: string;
  status: string;
  idle_expires_at: Date;
  absolute_expires_at: Date;
  revoked_at: Date | null;
  refresh_binding_hash: Buffer | null;
  binding_expires_at: Date | null;
  csrf_nonce: Buffer | null;
}

interface RefreshTokenRow {
  id: string;
  session_id: string;
  token_hash: Buffer;
  expires_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
  successor_id: string | null;
  successor_ciphertext: Buffer | null;
  successor_nonce: Buffer | null;
  successor_key_id: string | null;
  retry_until: Date | null;
}

function isFuture(value: Date | null): boolean {
  return value !== null && value.getTime() > Date.now();
}

async function lockSession(
  client: PoolClient,
  identity: SessionIdentity,
): Promise<SessionRow> {
  const result = await client.query<SessionRow>(
    'SELECT id::text, user_id::text, status, idle_expires_at, absolute_expires_at, ' +
    'revoked_at, refresh_binding_hash, binding_expires_at, csrf_nonce ' +
    'FROM app.sessions WHERE id = $1::uuid FOR UPDATE',
    [identity.sessionId],
  );
  const session = result.rows[0];
  if (
    session === undefined ||
    session.user_id !== identity.userId ||
    session.status !== 'active' ||
    !isFuture(session.idle_expires_at) ||
    !isFuture(session.absolute_expires_at) ||
    !isFuture(session.binding_expires_at) ||
    session.refresh_binding_hash === null ||
    session.csrf_nonce === null
  ) {
    throw new SessionAuthError();
  }
  return session;
}

async function lockRefreshFamily(client: PoolClient, sessionId: string): Promise<void> {
  // Session row is already locked. Lock every token in deterministic order so
  // rotation, replay revocation and logout share one global lock order.
  await client.query(
    'SELECT id FROM app.refresh_tokens WHERE session_id = $1::uuid ORDER BY id FOR UPDATE',
    [sessionId],
  );
}

async function lockIssuedRecoveryRows(client: PoolClient, sessionId: string): Promise<void> {
  // This is always after the session and refresh-token locks.
  await client.query(
    "SELECT fingerprint FROM app.auth_initdata_replays " +
    "WHERE session_id = $1::uuid AND status = 'issued' ORDER BY fingerprint FOR UPDATE",
    [sessionId],
  );
}

async function consumeLoginRecoveryEscrow(
  client: PoolClient,
  sessionId: string,
): Promise<void> {
  await lockIssuedRecoveryRows(client, sessionId);
  await client.query(
    "UPDATE app.auth_initdata_replays SET status = 'consumed', escrow_ciphertext = NULL, " +
    "escrow_nonce = NULL, escrow_key_id = NULL " +
    "WHERE session_id = $1::uuid AND status = 'issued'",
    [sessionId],
  );
}

async function revokeSessionFamily(
  client: PoolClient,
  identity: SessionIdentity,
  reason: 'logout' | 'refresh_reuse',
  eventType: 'session_revoked' | 'refresh_reuse',
): Promise<void> {
  await client.query(
    "UPDATE app.sessions SET status = 'revoked', revoked_at = clock_timestamp(), " +
    'revoked_reason = $2, refresh_binding_hash = NULL, binding_expires_at = NULL, csrf_nonce = NULL ' +
    "WHERE id = $1::uuid AND status = 'active'",
    [identity.sessionId, reason],
  );
  await client.query(
    'UPDATE app.refresh_tokens SET revoked_at = COALESCE(revoked_at, clock_timestamp()), ' +
    'successor_ciphertext = NULL, successor_nonce = NULL, successor_key_id = NULL ' +
    'WHERE session_id = $1::uuid',
    [identity.sessionId],
  );
  await client.query(
    "UPDATE app.auth_initdata_replays SET status = 'revoked', escrow_ciphertext = NULL, " +
    "escrow_nonce = NULL, escrow_key_id = NULL " +
    "WHERE session_id = $1::uuid AND status = 'issued'",
    [identity.sessionId],
  );
  await client.query(
    'INSERT INTO app.auth_audit_events ' +
    '(event_type, actor_user_id, session_id, outcome_code, correlation_id) ' +
    'VALUES ($1, $2::uuid, $3::uuid, $4, $5::uuid)',
    [
      eventType,
      identity.userId,
      identity.sessionId,
      eventType === 'refresh_reuse' ? 'reuse_detected' : 'success',
      randomUUID(),
    ],
  );
}

/**
 * Creates the first session and binds the pending initData replay claim.
 * Must be called after verified Telegram identity and RLS context installation,
 * in the same transaction that inserted the pending replay row.
 */
export async function createInitialSession(
  client: PoolClient,
  keys: AuthKeys,
  userId: string,
  fingerprint: string,
): Promise<CreatedSession> {
  const sessionId = randomUUID();
  const refreshToken = generateRefreshToken();
  const bindingValue = generateRefreshBindingValue();
  const csrfNonce = randomBytes(32);

  const sessionResult = await client.query<{
    absolute_expires_at: Date;
    binding_expires_at: Date;
  }>(
    'INSERT INTO app.sessions ' +
    '(id, user_id, idle_expires_at, absolute_expires_at, refresh_binding_hash, binding_expires_at, csrf_nonce) ' +
    'VALUES ($1::uuid, $2::uuid, statement_timestamp() + ($3 * interval \'1 second\'), ' +
    'statement_timestamp() + ($4 * interval \'1 second\'), $5, ' +
    'statement_timestamp() + ($4 * interval \'1 second\'), $6) ' +
    'RETURNING absolute_expires_at, binding_expires_at',
    [
      sessionId,
      userId,
      SESSION_IDLE_TTL_SECONDS,
      SESSION_ABSOLUTE_TTL_SECONDS,
      hashRefreshBinding(bindingValue),
      csrfNonce,
    ],
  );
  const session = sessionResult.rows[0];
  if (session === undefined) throw new Error('Session creation returned no row');

  const tokenResult = await client.query<{ id: string; expires_at: Date }>(
    'INSERT INTO app.refresh_tokens (session_id, token_hash, expires_at) ' +
    'SELECT $1::uuid, $2, LEAST(clock_timestamp() + ($3 * interval \'1 second\'), absolute_expires_at) ' +
    'FROM app.sessions WHERE id = $1::uuid RETURNING id::text, expires_at',
    [sessionId, hashRefreshToken(refreshToken), REFRESH_TOKEN_TTL_SECONDS],
  );
  const token = tokenResult.rows[0];
  if (token === undefined) throw new Error('Initial refresh-token creation returned no row');

  const escrow = encryptLoginEscrow(
    keys,
    { refreshToken, bindingValue },
    fingerprint,
    sessionId,
  );
  const bound = await client.query(
    "UPDATE app.auth_initdata_replays SET status = 'issued', user_id = $2::uuid, " +
    'session_id = $3::uuid, initial_refresh_token_id = $4::uuid, ' +
    'escrow_ciphertext = $5, escrow_nonce = $6, escrow_key_id = $7 ' +
    "WHERE fingerprint = $1 AND status = 'pending'",
    [
      fingerprint,
      userId,
      sessionId,
      token.id,
      escrow.ciphertext,
      escrow.nonce,
      escrow.keyId,
    ],
  );
  if (bound.rowCount !== 1) throw new SessionAuthError();

  await client.query(
    "INSERT INTO app.auth_audit_events " +
    "(event_type, actor_user_id, session_id, outcome_code, correlation_id) " +
    "VALUES ('session_created', $1::uuid, $2::uuid, 'success', $3::uuid)",
    [userId, sessionId, randomUUID()],
  );

  return {
    sessionId,
    refreshToken,
    bindingValue,
    csrfToken: createSessionCsrfToken(keys, sessionId, csrfNonce),
    refreshExpiresAt: token.expires_at,
    bindingExpiresAt: session.binding_expires_at,
    absoluteExpiresAt: session.absolute_expires_at,
  };
}

/** Performs strict single-family refresh rotation and bounded retry recovery. */
export async function rotateRefreshToken(
  client: PoolClient,
  keys: AuthKeys,
  identity: SessionIdentity,
  presentedToken: string,
  bindingValue: string,
  csrfCookie: string | undefined,
  csrfHeader: string | undefined,
  rotationRequestId?: string,
): Promise<RefreshOutcome> {
  const session = await lockSession(client, identity);
  if (session.refresh_binding_hash === null || !constantTimeEqual(hashRefreshBinding(bindingValue), session.refresh_binding_hash)) {
    throw new SessionAuthError();
  }
  if (!verifySessionCsrfPair(keys, identity.sessionId, session.csrf_nonce as Buffer, csrfCookie, csrfHeader)) {
    throw new SessionCsrfError();
  }

  await lockRefreshFamily(client, identity.sessionId);
  const tokenHash = hashRefreshToken(presentedToken);
  const tokenResult = await client.query<RefreshTokenRow>(
    'SELECT id::text, session_id::text, token_hash, expires_at, rotated_at, revoked_at, ' +
    'successor_id::text, successor_ciphertext, successor_nonce, successor_key_id, retry_until ' +
    'FROM app.refresh_tokens WHERE token_hash = $1 FOR UPDATE',
    [tokenHash],
  );
  const token = tokenResult.rows[0];
  if (
    token === undefined ||
    token.session_id !== identity.sessionId ||
    !constantTimeEqual(token.token_hash, tokenHash) ||
    token.revoked_at !== null
  ) {
    throw new SessionAuthError();
  }

  const csrfToken = createSessionCsrfToken(keys, identity.sessionId, session.csrf_nonce as Buffer);
  if (token.rotated_at !== null) {
    if (token.retry_until !== null && token.retry_until.getTime() > Date.now()) {
      if (
        token.successor_id === null ||
        token.successor_ciphertext === null ||
        token.successor_nonce === null ||
        token.successor_key_id === null
      ) {
        throw new SessionAuthError();
      }
      const successor = decryptSuccessor(
        keys,
        token.successor_ciphertext,
        token.successor_nonce,
        token.successor_key_id,
        identity.sessionId,
        token.id,
      );
      if (successor === undefined) throw new SessionAuthError();

      const successorResult = await client.query<{ expires_at: Date }>(
        'SELECT expires_at FROM app.refresh_tokens ' +
        'WHERE id = $1::uuid AND session_id = $2::uuid AND token_hash = $3 ' +
        'AND revoked_at IS NULL AND expires_at > clock_timestamp()',
        [token.successor_id, identity.sessionId, hashRefreshToken(successor)],
      );
      const successorRow = successorResult.rows[0];
      if (successorRow === undefined) throw new SessionAuthError();

      return {
        kind: 'success',
        refreshToken: successor,
        bindingValue,
        csrfToken,
        refreshExpiresAt: successorRow.expires_at,
        bindingExpiresAt: session.binding_expires_at as Date,
        absoluteExpiresAt: session.absolute_expires_at,
        rotated: false,
      };
    }

    await lockIssuedRecoveryRows(client, identity.sessionId);
    await revokeSessionFamily(client, identity, 'refresh_reuse', 'refresh_reuse');
    return { kind: 'revoked' };
  }

  if (!isFuture(token.expires_at)) throw new SessionAuthError();

  const successorToken = generateRefreshToken();
  const successorId = randomUUID();
  const encrypted = encryptSuccessor(keys, successorToken, identity.sessionId, token.id);
  const successorResult = await client.query<{ expires_at: Date }>(
    'INSERT INTO app.refresh_tokens (id, session_id, token_hash, expires_at) ' +
    'SELECT $1::uuid, s.id, $3, LEAST(clock_timestamp() + ($4 * interval \'1 second\'), s.absolute_expires_at) ' +
    'FROM app.sessions s WHERE s.id = $2::uuid RETURNING expires_at',
    [successorId, identity.sessionId, hashRefreshToken(successorToken), REFRESH_TOKEN_TTL_SECONDS],
  );
  const successorRow = successorResult.rows[0];
  if (successorRow === undefined) throw new SessionAuthError();

  const requestId = rotationRequestId !== undefined &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rotationRequestId)
    ? rotationRequestId
    : randomUUID();

  await client.query(
    'UPDATE app.refresh_tokens SET rotated_at = clock_timestamp(), successor_id = $2::uuid, ' +
    'successor_ciphertext = $3, successor_nonce = $4, successor_key_id = $5, ' +
    'retry_until = clock_timestamp() + ($6 * interval \'1 second\'), rotation_request_id = $7::uuid ' +
    'WHERE id = $1::uuid',
    [
      token.id,
      successorId,
      encrypted.ciphertext,
      encrypted.nonce,
      encrypted.keyId,
      REFRESH_ROTATION_WINDOW_SECONDS,
      requestId,
    ],
  );

  await consumeLoginRecoveryEscrow(client, identity.sessionId);
  await client.query(
    'UPDATE app.sessions SET last_used_at = clock_timestamp(), ' +
    'idle_expires_at = LEAST(clock_timestamp() + ($2 * interval \'1 second\'), absolute_expires_at) ' +
    'WHERE id = $1::uuid',
    [identity.sessionId, SESSION_IDLE_TTL_SECONDS],
  );

  return {
    kind: 'success',
    refreshToken: successorToken,
    bindingValue,
    csrfToken,
    refreshExpiresAt: successorRow.expires_at,
    bindingExpiresAt: session.binding_expires_at as Date,
    absoluteExpiresAt: session.absolute_expires_at,
    rotated: true,
  };
}

/** Revokes one device/session family and its recovery material atomically. */
export async function logoutSession(
  client: PoolClient,
  keys: AuthKeys,
  identity: SessionIdentity,
  csrfCookie: string | undefined,
  csrfHeader: string | undefined,
): Promise<boolean> {
  const result = await client.query<{ status: string; csrf_nonce: Buffer | null }>(
    'SELECT status, csrf_nonce FROM app.sessions WHERE id = $1::uuid AND user_id = $2::uuid FOR UPDATE',
    [identity.sessionId, identity.userId],
  );
  const row = result.rows[0];
  if (row === undefined || row.status !== 'active') return false;
  if (row.csrf_nonce === null || !verifySessionCsrfPair(keys, identity.sessionId, row.csrf_nonce, csrfCookie, csrfHeader)) {
    throw new SessionCsrfError();
  }

  await lockRefreshFamily(client, identity.sessionId);
  await lockIssuedRecoveryRows(client, identity.sessionId);
  await revokeSessionFamily(client, identity, 'logout', 'session_revoked');
  return true;
}


/**
 * Restores the initial refresh+binding pair after a lost login response.
 * Caller must have verified fresh Telegram initData and both recovery proofs.
 * The lock order is session -> refresh-token rows -> replay row.
 */
export async function recoverInitialSession(
  client: PoolClient,
  keys: AuthKeys,
  identity: SessionIdentity & { readonly initialRefreshTokenId: string },
  fingerprint: string,
  idempotencyKeyHash: Buffer,
  recoverySecretHash: Buffer,
  csrfMode: 'anonymous' | 'session' | 'either',
  csrfCookie: string | undefined,
  csrfHeader: string | undefined,
): Promise<CreatedSession> {
  const session = await lockSession(client, identity);
  await lockRefreshFamily(client, identity.sessionId);

  const tokenResult = await client.query<RefreshTokenRow>(
    'SELECT id::text, session_id::text, token_hash, expires_at, rotated_at, revoked_at, ' +
    'successor_id::text, successor_ciphertext, successor_nonce, successor_key_id, retry_until ' +
    'FROM app.refresh_tokens WHERE id = $1::uuid FOR UPDATE',
    [identity.initialRefreshTokenId],
  );
  const token = tokenResult.rows[0];

  const replayResult = await client.query<{
    fingerprint: string;
    idempotency_key_hash: Buffer;
    recovery_secret_hash: Buffer;
    status: string;
    expires_at: Date;
    user_id: string;
    session_id: string;
    initial_refresh_token_id: string;
    escrow_ciphertext: Buffer | null;
    escrow_nonce: Buffer | null;
    escrow_key_id: string | null;
  }>(
    'SELECT fingerprint, idempotency_key_hash, recovery_secret_hash, status, expires_at, ' +
    'user_id::text, session_id::text, initial_refresh_token_id::text, ' +
    'escrow_ciphertext, escrow_nonce, escrow_key_id ' +
    'FROM app.auth_initdata_replays WHERE fingerprint = $1 FOR UPDATE',
    [fingerprint],
  );
  const replay = replayResult.rows[0];

  if (
    token === undefined ||
    token.session_id !== identity.sessionId ||
    token.id !== identity.initialRefreshTokenId ||
    token.rotated_at !== null ||
    token.revoked_at !== null ||
    !isFuture(token.expires_at) ||
    replay === undefined ||
    replay.status !== 'issued' ||
    replay.user_id !== identity.userId ||
    replay.session_id !== identity.sessionId ||
    replay.initial_refresh_token_id !== identity.initialRefreshTokenId ||
    !isFuture(replay.expires_at) ||
    !constantTimeEqual(replay.idempotency_key_hash, idempotencyKeyHash) ||
    !constantTimeEqual(replay.recovery_secret_hash, recoverySecretHash) ||
    replay.escrow_ciphertext === null ||
    replay.escrow_nonce === null ||
    replay.escrow_key_id === null ||
    session.refresh_binding_hash === null ||
    session.csrf_nonce === null
  ) {
    throw new SessionAuthError();
  }

  const sessionCsrfValid = verifySessionCsrfPair(
    keys,
    identity.sessionId,
    session.csrf_nonce as Buffer,
    csrfCookie,
    csrfHeader,
  );
  const csrfValid = csrfMode === 'anonymous'
    ? verifyAnonymousCsrfPair(keys, csrfCookie, csrfHeader)
    : csrfMode === 'session'
      ? sessionCsrfValid
      : sessionCsrfValid || verifyAnonymousCsrfPair(keys, csrfCookie, csrfHeader);
  if (!csrfValid) throw new SessionCsrfError();

  const credentials = decryptLoginEscrow(
    keys,
    {
      ciphertext: replay.escrow_ciphertext,
      nonce: replay.escrow_nonce,
      keyId: replay.escrow_key_id,
    },
    fingerprint,
    identity.sessionId,
  );
  if (
    credentials === undefined ||
    !constantTimeEqual(hashRefreshToken(credentials.refreshToken), token.token_hash) ||
    !constantTimeEqual(hashRefreshBinding(credentials.bindingValue), session.refresh_binding_hash)
  ) {
    throw new SessionAuthError();
  }

  return {
    sessionId: identity.sessionId,
    refreshToken: credentials.refreshToken,
    bindingValue: credentials.bindingValue,
    csrfToken: createSessionCsrfToken(keys, identity.sessionId, session.csrf_nonce as Buffer),
    refreshExpiresAt: token.expires_at,
    bindingExpiresAt: session.binding_expires_at as Date,
    absoluteExpiresAt: session.absolute_expires_at,
  };
}
