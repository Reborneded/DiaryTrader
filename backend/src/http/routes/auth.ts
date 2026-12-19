/**
 * HTTP authentication endpoints.
 *
 * Routes are mounted only when validated auth configuration and key material
 * are present. All stateful operations use the existing transaction-bound
 * identity/session services; this module does not implement a second auth path.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import type { RouteHandler } from './index';
import type { AppDependencies } from '../../app';
import { ACCESS_TOKEN_TTL_SECONDS, CSRF_HEADER_NAME, INIT_DATA_MAX_AGE_SECONDS } from '../../auth/constants';
import { createAnonymousCsrfToken, createSessionCsrfToken, verifyAnonymousCsrfPair } from '../../auth/csrf';
import { fingerprintVerifiedInitData } from '../../auth/initDataFingerprint';
import { signProbeValue, verifyProbeCookie } from '../../auth/probe';
import { buildJwks, signAccessToken, verifyAccessToken } from '../../auth/jwt';
import { hashLoginRecoveryProof, hashRefreshToken, hashRefreshBinding } from '../../auth/tokens';
import { verifyInitData } from '../../auth/telegramInitData';
import type { VerifiedInitData } from '../../auth/telegramInitData';
import {
  createInitialSession,
  logoutSession,
  recoverInitialSession,
  rotateRefreshToken,
  SessionAuthError,
} from '../../auth/sessionService';
import {
  SessionContextError,
  withAccessRlsContext,
  withRefreshRlsContext,
} from '../../auth/sessionContext';
import { withTelegramLoginContext } from '../../auth/telegramIdentity';
import {
  AuthHttpError,
  clearProbeCookie,
  clearSessionAuthCookies,
  parseAuthCookies,
  readJsonStringObject,
  readSingleHeader,
  requireExactOrigin,
  setAnonymousCsrfCookie,
  setCsrfCookie,
  setProbeCookie,
  setAuthResponseHeaders,
  setSessionAuthCookies,
} from '../authSecurity';
import { enforceIdentifierRateLimit, enforceIpRateLimit } from '../rateLimitHttp';
import { RATE_LIMIT_POLICIES } from '../rateLimitPolicies';
import { sendJson } from '../middlewares/errorHandler';

function pathnameOf(req: IncomingMessage): string {
  return new URL(req.url ?? '/', 'http://localhost').pathname;
}

function requireAuth(deps: AppDependencies) {
  if (deps.config.auth === undefined || deps.authKeys === undefined) {
    throw new AuthHttpError(503, 'AUTH_UNAVAILABLE', 'Authentication is unavailable');
  }
  return { config: deps.config.auth, keys: deps.authKeys };
}

function requireCsrfHeader(req: IncomingMessage): string | undefined {
  return readSingleHeader(req, CSRF_HEADER_NAME);
}

function requireCookiePair(cookies: ReturnType<typeof parseAuthCookies>): {
  refreshToken: string;
  bindingValue: string;
} {
  if (cookies.refreshToken === undefined || cookies.bindingValue === undefined) {
    throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  }
  return { refreshToken: cookies.refreshToken, bindingValue: cookies.bindingValue };
}

function bearerToken(req: IncomingMessage): string | undefined {
  const value = readSingleHeader(req, 'authorization');
  if (value === undefined) return undefined;
  const match = /^Bearer ([A-Za-z0-9._~-]{1,8192})$/.exec(value);
  if (match === null) {
    throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  }
  return match[1];
}

function setSessionCookies(
  res: ServerResponse,
  deps: AppDependencies,
  credentials: {
    refreshToken: string;
    bindingValue: string;
    csrfToken: string;
    refreshExpiresAt: Date;
    bindingExpiresAt: Date;
  },
): void {
  const auth = deps.config.auth;
  if (auth === undefined) throw new AuthHttpError(503, 'AUTH_UNAVAILABLE', 'Authentication is unavailable');
  setSessionAuthCookies(res, auth, deps.config.nodeEnv === 'production', credentials);
}

export const authRoutes: RouteHandler = async (
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppDependencies,
): Promise<boolean> => {
  const path = pathnameOf(req);
  const knownPath = path === '/api/v1/auth/cookie-probe' ||
    path === '/api/v1/auth/csrf' ||
    path === '/api/v1/auth/telegram' ||
    path === '/api/v1/auth/refresh' ||
    path === '/api/v1/auth/logout' ||
    path === '/api/v1/auth/jwks';
  if (!knownPath) return false;

  const { config, keys } = requireAuth(deps);
  setAuthResponseHeaders(res);

  if (req.method === 'POST' && path === '/api/v1/auth/cookie-probe') {
    requireExactOrigin(req, config.allowedOrigins);
    await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.csrfIp);
    const cookies = parseAuthCookies(req);
    if (cookies.probeValue !== undefined && verifyProbeCookie(keys, cookies.probeValue)) {
      clearProbeCookie(res, config, deps.config.nodeEnv === 'production');
      sendJson(res, 200, { supported: true });
      return true;
    }

    const probeValue = randomBytes(32).toString('base64url');
    setProbeCookie(
      res,
      config,
      deps.config.nodeEnv === 'production',
      signProbeValue(keys, probeValue),
    );
    sendJson(res, 200, { supported: false, retry: true });
    return true;
  }

  if ((req.method === 'GET' || req.method === 'POST') && path === '/api/v1/auth/csrf') {
    requireExactOrigin(req, config.allowedOrigins);
    await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.csrfIp);
    const cookies = parseAuthCookies(req);
    let csrfToken: string;
    let expiresAt: Date;
    if (cookies.refreshToken !== undefined || cookies.bindingValue !== undefined) {
      const pair = requireCookiePair(cookies);
      let sessionCsrf: { token: string; expiry: Date };
      try {
        sessionCsrf = await withRefreshRlsContext(
          deps.db.pool,
          hashRefreshToken(pair.refreshToken),
          hashRefreshBinding(pair.bindingValue),
          keys.rlsContextKey,
          async (client, identity) => {
            const result = await client.query<{ csrf_nonce: Buffer | null; binding_expires_at: Date | null }>(
              "SELECT csrf_nonce, binding_expires_at FROM app.sessions " +
              "WHERE id = $1::uuid AND status = 'active'",
              [identity.sessionId],
            );
            const row = result.rows[0];
            if (row === undefined || row.csrf_nonce === null || row.binding_expires_at === null ||
                row.binding_expires_at.getTime() <= Date.now()) {
              throw new SessionAuthError();
            }
            return {
              token: createSessionCsrfToken(keys, identity.sessionId, row.csrf_nonce),
              expiry: row.binding_expires_at,
            };
          },
        );
      } catch (error) {
        if (!(error instanceof SessionContextError) && !(error instanceof SessionAuthError)) {
          throw error;
        }

        // A complete but expired/revoked session must not block a fresh
        // Telegram login. Partial cookie pairs remain rejected.
        clearSessionAuthCookies(res, config, deps.config.nodeEnv === 'production');
        const clearedCookies = res.getHeader('Set-Cookie');
        csrfToken = createAnonymousCsrfToken(keys);
        expiresAt = new Date(Date.now() + INIT_DATA_MAX_AGE_SECONDS * 1000);
        setAnonymousCsrfCookie(
          res,
          config,
          deps.config.nodeEnv === 'production',
          csrfToken,
          INIT_DATA_MAX_AGE_SECONDS,
        );
        const anonymousCookie = res.getHeader('Set-Cookie');
        const cleared = Array.isArray(clearedCookies) ? clearedCookies : [clearedCookies];
        const anonymous = Array.isArray(anonymousCookie) ? anonymousCookie : [anonymousCookie];
        res.setHeader('Set-Cookie', [...cleared, ...anonymous].filter(
          (cookie): cookie is string => typeof cookie === 'string',
        ));
        sendJson(res, 200, {
          csrfToken,
          expiresIn: INIT_DATA_MAX_AGE_SECONDS,
        });
        return true;
      }
      csrfToken = sessionCsrf.token;
      expiresAt = sessionCsrf.expiry;
      setCsrfCookie(res, config, deps.config.nodeEnv === 'production', csrfToken, expiresAt);
    } else {
      csrfToken = createAnonymousCsrfToken(keys);
      expiresAt = new Date(Date.now() + INIT_DATA_MAX_AGE_SECONDS * 1000);
      setAnonymousCsrfCookie(
        res,
        config,
        deps.config.nodeEnv === 'production',
        csrfToken,
        INIT_DATA_MAX_AGE_SECONDS,
      );
    }
    sendJson(res, 200, {
      csrfToken,
      expiresIn: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
    });
    return true;
  }

  if (req.method === 'POST' && path === '/api/v1/auth/telegram') {
    requireExactOrigin(req, config.allowedOrigins);
    await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.loginIp);
    const body = await readJsonStringObject(
      req,
      ['initData', 'idempotencyKey', 'recoverySecret'],
      ['initData', 'idempotencyKey', 'recoverySecret'],
    );
    const cookies = parseAuthCookies(req);
    const csrfHeader = requireCsrfHeader(req);
    if (!/^[A-Za-z0-9_-]{43}$/.test(body.idempotencyKey as string) ||
        !/^[A-Za-z0-9_-]{43}$/.test(body.recoverySecret as string)) {
      throw new AuthHttpError(400, 'INVALID_REQUEST', 'Invalid login recovery proof');
    }
    let verified: VerifiedInitData;
    try {
      verified = verifyInitData(body.initData as string, config.botToken);
    } catch {
      throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    }
    await enforceIdentifierRateLimit(
      deps,
      RATE_LIMIT_POLICIES.loginIdentity,
      'telegram:' + verified.user.id,
    );

    const fingerprint = fingerprintVerifiedInitData(keys, verified);
    const idempotencyHash = hashLoginRecoveryProof('idempotency', body.idempotencyKey as string);
    const recoveryHash = hashLoginRecoveryProof('recovery', body.recoverySecret as string);

    let outcome;
    try {
      outcome = await withTelegramLoginContext(
      deps.db.pool,
      verified,
      keys.rlsContextKey,
      fingerprint,
      idempotencyHash,
      recoveryHash,
      async (client, userId) => {
        if (!verifyAnonymousCsrfPair(keys, cookies.csrfToken, csrfHeader)) {
          throw new AuthHttpError(403, 'CSRF_INVALID', 'Request verification failed');
        }
        const credentials = await createInitialSession(client, keys, userId, fingerprint);
        await client.query(
          "INSERT INTO app.product_events (event_id, event_type, actor_user_id, session_id) " +
          "VALUES ($1::uuid, 'session_started', $2::uuid, $3::uuid)",
          [randomUUID(), userId, credentials.sessionId],
        );
        return { credentials, userId };
      },
      async (client, identity) => ({
        credentials: await recoverInitialSession(
          client,
          keys,
          identity,
          fingerprint,
          idempotencyHash,
          recoveryHash,
          'either',
          cookies.csrfToken,
          csrfHeader,
        ),
        userId: identity.userId,
      }),
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'Authentication required') {
        throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
      }
      throw error;
    }

    const session = outcome.value.credentials;
    const accessToken = await signAccessToken(keys, config, {
      sub: outcome.value.userId,
      sid: session.sessionId,
    });
    setSessionCookies(res, deps, session);
    sendJson(res, 200, {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      csrfToken: session.csrfToken,
      recovered: outcome.kind === 'recovered',
    });
    return true;
  }

  if (req.method === 'POST' && path === '/api/v1/auth/refresh') {
    requireExactOrigin(req, config.allowedOrigins);
    await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.refreshIp);
    const cookies = parseAuthCookies(req);
    const pair = requireCookiePair(cookies);
    const csrfHeader = requireCsrfHeader(req);
    await enforceIdentifierRateLimit(
      deps,
      RATE_LIMIT_POLICIES.refreshCredential,
      pair.refreshToken,
    );
    const refreshed = await withRefreshRlsContext(
      deps.db.pool,
      hashRefreshToken(pair.refreshToken),
      hashRefreshBinding(pair.bindingValue),
      keys.rlsContextKey,
      async (client, identity) => ({
        outcome: await rotateRefreshToken(
          client,
          keys,
          identity,
          pair.refreshToken,
          pair.bindingValue,
          cookies.csrfToken,
          csrfHeader,
          readSingleHeader(req, 'x-request-id'),
        ),
        identity,
      }),
    );
    if (refreshed.outcome.kind === 'revoked') {
      clearSessionAuthCookies(res, config, deps.config.nodeEnv === 'production');
      throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
    }
    const outcome = refreshed.outcome;
    const accessToken = await signAccessToken(keys, config, {
      sub: refreshed.identity.userId,
      sid: refreshed.identity.sessionId,
    });
    setSessionCookies(res, deps, outcome);
    sendJson(res, 200, {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      csrfToken: outcome.csrfToken,
      rotated: outcome.rotated,
    });
    return true;
  }

  if (req.method === 'POST' && path === '/api/v1/auth/logout') {
    requireExactOrigin(req, config.allowedOrigins);
    await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.logoutIp);
    const cookies = parseAuthCookies(req);
    const csrfHeader = requireCsrfHeader(req);
    const token = bearerToken(req);
    let claims;
    if (token !== undefined) {
      try {
        claims = await verifyAccessToken(keys, config, token);
      } catch {
        // An expired or otherwise unusable access JWT may fall back to the
        // independently authenticated refresh+binding cookie pair.
        if (cookies.refreshToken === undefined || cookies.bindingValue === undefined) {
          throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
        }
      }
    }
    if (claims !== undefined) {
      await enforceIdentifierRateLimit(deps, RATE_LIMIT_POLICIES.logoutSession, claims.sid);
      await withAccessRlsContext(
        deps.db.pool,
        claims.sub,
        claims.sid,
        keys.rlsContextKey,
        (client, identity) => logoutSession(client, keys, identity, cookies.csrfToken, csrfHeader),
      );
    } else {
      const pair = requireCookiePair(cookies);
      const identity = await withRefreshRlsContext(
        deps.db.pool,
        hashRefreshToken(pair.refreshToken),
        hashRefreshBinding(pair.bindingValue),
        keys.rlsContextKey,
        async (_client, resolved) => resolved,
      );
      await enforceIdentifierRateLimit(deps, RATE_LIMIT_POLICIES.logoutSession, identity.sessionId);
      await withRefreshRlsContext(
        deps.db.pool,
        hashRefreshToken(pair.refreshToken),
        hashRefreshBinding(pair.bindingValue),
        keys.rlsContextKey,
        (client, resolved) => logoutSession(client, keys, resolved, cookies.csrfToken, csrfHeader),
      );
    }
    clearSessionAuthCookies(res, config, deps.config.nodeEnv === 'production');
    sendJson(res, 200, { status: 'ok' });
    return true;
  }

  if (req.method === 'GET' && path === '/api/v1/auth/jwks') {
    await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.jwksIp);
    sendJson(res, 200, buildJwks(keys));
    return true;
  }

  return false;
};
