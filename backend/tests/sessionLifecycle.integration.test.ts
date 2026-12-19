import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { test } from 'node:test';
import { loadAuthKeys } from '../src/auth/keys';
import type { AuthConfig } from '../src/config/env';
import {
  createInitialSession,
  logoutSession,
  recoverInitialSession,
  rotateRefreshToken,
} from '../src/auth/sessionService';
import {
  createAnonymousCsrfToken,
} from '../src/auth/csrf';
import { fingerprintVerifiedInitData } from '../src/auth/initDataFingerprint';
import {
  hashLoginRecoveryProof,
  hashRefreshToken,
} from '../src/auth/tokens';
import { withTelegramLoginContext } from '../src/auth/telegramIdentity';
import { withRlsContext } from '../src/db/rlsContext';
import type { SessionIdentity } from '../src/auth/sessionContext';
import type { VerifiedInitData } from '../src/auth/telegramInitData';

const databaseUrl = process.env.TEST_DATABASE_URL;
const migrationsDatabaseUrl = process.env.TEST_MIGRATIONS_DATABASE_URL;
const enabled =
  process.env.RUN_POSTGRES_SECURITY_TESTS === '1' &&
  databaseUrl !== undefined &&
  migrationsDatabaseUrl !== undefined;

function telegramId(): string {
  return (randomBytes(8).readBigUInt64BE() % 9_000_000_000_000_000_000n + 1n).toString();
}

function makeAuthConfig(): AuthConfig {
  const pair = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    botToken: 'test-bot-token',
    jwtIssuer: 'diarytrader-test',
    jwtAudience: 'diarytrader-api-test',
    jwtKeys: [{ kid: 'active', privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey }],
    jwtActiveKid: 'active',
    refreshSuccessorKeys: [{ kid: 'successor', keyBase64: randomBytes(32).toString('base64') }],
    loginEscrowKeys: [{ kid: 'escrow-v1', keyBase64: randomBytes(32).toString('base64') }],
    initDataFingerprintKeyBase64: randomBytes(32).toString('base64'),
    csrfSigningKeyId: 'csrf-v1',
    csrfSigningKeyBase64: randomBytes(32).toString('base64'),
    rateLimitHmacKeyBase64: Buffer.alloc(32, 8).toString('base64'),
    trustedProxyCidrs: [],
    probeKeyBase64: randomBytes(32).toString('base64'),
    rlsContextKeyId: 'session-lifecycle-test',
    rlsContextKeyBase64: randomBytes(32).toString('base64'),
    cookieSameSite: 'lax',
  allowedOrigins: ['https://example.test'],
  };
}

test('session lifecycle creates, recovers, rotates, retries, revokes replayed family and logs out', {
  skip: !enabled,
}, async () => {
  const owner = new Client({ connectionString: migrationsDatabaseUrl });
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const authKeys = await loadAuthKeys(makeAuthConfig());
  const telegramUserId = telegramId();
  let resolvedUserId: string | undefined;
  let ownerConnected = false;
  let keyInserted = false;

  const createSession = async () => {
    const authDate = Math.floor(Date.now() / 1000);
    const verified: VerifiedInitData = {
      authDate,
      user: { id: telegramUserId },
      dataCheckString: 'auth_date=' + authDate + '\nquery_id=' + randomUUID() + '\nuser={"id":' + telegramUserId + '}',
    };
    const fingerprint = fingerprintVerifiedInitData(authKeys, verified);
    const idempotencyKey = randomBytes(32).toString('base64url');
    const recoverySecret = randomBytes(32).toString('base64url');
    const idempotencyHash = hashLoginRecoveryProof('idempotency', idempotencyKey);
    const recoveryHash = hashLoginRecoveryProof('recovery', recoverySecret);
    const anonymousCsrf = createAnonymousCsrfToken(authKeys);

    const outcome = await withTelegramLoginContext(
      pool,
      verified,
      authKeys.rlsContextKey,
      fingerprint,
      idempotencyHash,
      recoveryHash,
      async (client, userId) => {
        resolvedUserId = userId;
        return createInitialSession(client, authKeys, userId, fingerprint);
      },
      async () => {
        throw new Error('Unexpected login recovery branch');
      },
    );
    assert.equal(outcome.kind, 'created');
    if (outcome.kind !== 'created') throw new Error('Expected initial session creation');
    return {
      created: outcome.value,
      verified,
      fingerprint,
      idempotencyHash,
      recoveryHash,
      anonymousCsrf,
    };
  };

  try {
    await owner.connect();
    ownerConnected = true;
    await owner.query(
      'INSERT INTO app_private.rls_context_keys (key_id, secret) VALUES ($1, $2)',
      [authKeys.rlsContextKey.keyId, authKeys.rlsContextKey.secret],
    );
    keyInserted = true;

    const first = await createSession();
    assert.ok(resolvedUserId);

    const recovered = await withTelegramLoginContext(
      pool,
      first.verified,
      authKeys.rlsContextKey,
      first.fingerprint,
      first.idempotencyHash,
      first.recoveryHash,
      async () => {
        throw new Error('Duplicate initData must not create another session');
      },
      (client, identity) => recoverInitialSession(
        client,
        authKeys,
        identity,
        first.fingerprint,
        first.idempotencyHash,
        first.recoveryHash,
        'anonymous',
        first.anonymousCsrf,
        first.anonymousCsrf,
      ),
    );
    assert.equal(recovered.kind, 'recovered');
    if (recovered.kind !== 'recovered') throw new Error('Expected initial-login recovery');
    assert.equal(recovered.value.sessionId, first.created.sessionId);
    assert.equal(recovered.value.refreshToken, first.created.refreshToken);
    assert.equal(recovered.value.bindingValue, first.created.bindingValue);
    assert.equal(recovered.value.csrfToken, first.created.csrfToken);

    const identity: SessionIdentity = {
      sessionId: first.created.sessionId,
      userId: resolvedUserId,
      telegramUserId,
    };

    const escrowRow = await owner.query<{
      escrow_ciphertext: Buffer;
      escrow_nonce: Buffer;
      escrow_key_id: string;
    }>(
      'SELECT escrow_ciphertext, escrow_nonce, escrow_key_id ' +
      'FROM app.auth_initdata_replays WHERE session_id = $1::uuid',
      [first.created.sessionId],
    );
    assert.equal(escrowRow.rowCount, 1);
    assert.ok(escrowRow.rows[0]?.escrow_ciphertext.length > 16);
    assert.equal(escrowRow.rows[0]?.escrow_nonce.length, 12);
    assert.equal(escrowRow.rows[0]?.escrow_key_id, 'escrow-v1');

    const firstRotation = await withRlsContext(
      pool,
      resolvedUserId,
      telegramUserId,
      authKeys.rlsContextKey,
      (client) => rotateRefreshToken(
        client,
        authKeys,
        identity,
        first.created.refreshToken,
        first.created.bindingValue,
        first.created.csrfToken,
        first.created.csrfToken,
        randomUUID(),
      ),
    );
    assert.equal(firstRotation.kind, 'success');
    if (firstRotation.kind !== 'success') throw new Error('Expected successful first rotation');
    assert.equal(firstRotation.rotated, true);
    assert.notEqual(firstRotation.refreshToken, first.created.refreshToken);
    assert.equal(firstRotation.csrfToken, first.created.csrfToken);

    const retry = await withRlsContext(
      pool,
      resolvedUserId,
      telegramUserId,
      authKeys.rlsContextKey,
      (client) => rotateRefreshToken(
        client,
        authKeys,
        identity,
        first.created.refreshToken,
        first.created.bindingValue,
        first.created.csrfToken,
        first.created.csrfToken,
        randomUUID(),
      ),
    );
    assert.equal(retry.kind, 'success');
    if (retry.kind !== 'success') throw new Error('Expected bounded retry success');
    assert.equal(retry.rotated, false);
    assert.equal(retry.refreshToken, firstRotation.refreshToken);

    const tokenId = await owner.query<{ id: string }>(
      'SELECT id::text FROM app.refresh_tokens WHERE token_hash = $1',
      [hashRefreshToken(first.created.refreshToken)],
    );
    assert.equal(tokenId.rowCount, 1);
    await owner.query(
      "UPDATE app.refresh_tokens SET rotated_at = clock_timestamp() - interval '16 seconds', " +
      "retry_until = clock_timestamp() - interval '1 second' WHERE id = $1::uuid",
      [tokenId.rows[0]?.id],
    );

    const replay = await withRlsContext(
      pool,
      resolvedUserId,
      telegramUserId,
      authKeys.rlsContextKey,
      (client) => rotateRefreshToken(
        client,
        authKeys,
        identity,
        first.created.refreshToken,
        first.created.bindingValue,
        first.created.csrfToken,
        first.created.csrfToken,
        randomUUID(),
      ),
    );
    assert.deepEqual(replay, { kind: 'revoked' });

    const revoked = await owner.query<{
      status: string;
      refresh_binding_hash: Buffer | null;
      csrf_nonce: Buffer | null;
    }>(
      'SELECT status, refresh_binding_hash, csrf_nonce FROM app.sessions WHERE id = $1::uuid',
      [first.created.sessionId],
    );
    assert.equal(revoked.rows[0]?.status, 'revoked');
    assert.equal(revoked.rows[0]?.refresh_binding_hash, null);
    assert.equal(revoked.rows[0]?.csrf_nonce, null);

    const refreshRows = await owner.query<{ total: string; revoked: string }>(
      'SELECT count(*)::text AS total, count(*) FILTER (WHERE revoked_at IS NOT NULL)::text AS revoked ' +
      'FROM app.refresh_tokens WHERE session_id = $1::uuid',
      [first.created.sessionId],
    );
    assert.equal(refreshRows.rows[0]?.total, '2');
    assert.equal(refreshRows.rows[0]?.revoked, '2');

    const replayRows = await owner.query<{ status: string; escrow_ciphertext: Buffer | null }>(
      'SELECT status, escrow_ciphertext FROM app.auth_initdata_replays WHERE session_id = $1::uuid',
      [first.created.sessionId],
    );
    assert.equal(replayRows.rows[0]?.status, 'consumed');
    assert.equal(replayRows.rows[0]?.escrow_ciphertext, null);

    const second = await createSession();
    assert.ok(resolvedUserId);
    const secondIdentity: SessionIdentity = {
      sessionId: second.created.sessionId,
      userId: resolvedUserId,
      telegramUserId,
    };
    const loggedOut = await withRlsContext(
      pool,
      resolvedUserId,
      telegramUserId,
      authKeys.rlsContextKey,
      (client) => logoutSession(client, authKeys, secondIdentity, second.created.csrfToken, second.created.csrfToken),
    );
    assert.equal(loggedOut, true);
    const loggedOutAgain = await withRlsContext(
      pool,
      resolvedUserId,
      telegramUserId,
      authKeys.rlsContextKey,
      (client) => logoutSession(client, authKeys, secondIdentity, second.created.csrfToken, second.created.csrfToken),
    );
    assert.equal(loggedOutAgain, false);

    const events = await owner.query<{ event_type: string; outcome_code: string }>(
      'SELECT event_type, outcome_code FROM app.auth_audit_events ' +
      'WHERE actor_user_id = $1::uuid ORDER BY occurred_at, event_id',
      [resolvedUserId],
    );
    assert.deepEqual(events.rows.map((row) => row.event_type), [
      'session_created',
      'refresh_reuse',
      'session_created',
      'session_revoked',
    ]);
    assert.equal(events.rows[1]?.outcome_code, 'reuse_detected');
  } finally {
    if (resolvedUserId !== undefined) {
      await owner.query('DELETE FROM app.auth_audit_events WHERE actor_user_id = $1::uuid', [resolvedUserId]);
      await owner.query('DELETE FROM app.auth_initdata_replays WHERE user_id = $1::uuid', [resolvedUserId]);
      await owner.query('DELETE FROM app.refresh_tokens WHERE session_id IN (SELECT id FROM app.sessions WHERE user_id = $1::uuid)', [resolvedUserId]);
      await owner.query('DELETE FROM app.sessions WHERE user_id = $1::uuid', [resolvedUserId]);
      await owner.query('DELETE FROM app_private.users WHERE id = $1::uuid', [resolvedUserId]);
    }
    if (keyInserted) {
      await owner.query('DELETE FROM app_private.rls_context_keys WHERE key_id = $1', [authKeys.rlsContextKey.keyId]);
    }
    await pool.end();
    if (ownerConnected) await owner.end();
  }
});
