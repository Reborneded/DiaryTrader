/**
 * Minimal authenticated product-analytics event ingestion.
 *
 * The client may report only app_opened and section_viewed. session_started
 * is emitted by the server during initial session creation. Payloads contain
 * no trade details, arbitrary properties, or client timestamps.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RouteHandler } from './index';
import type { AppDependencies } from '../../app';
import { verifyAccessToken } from '../../auth/jwt';
import { verifySessionCsrfPair } from '../../auth/csrf';
import { withAccessRlsContext } from '../../auth/sessionContext';
import {
  AuthHttpError,
  parseAuthCookies,
  readJsonStringObject,
  readSingleHeader,
  requireExactOrigin,
  setAuthResponseHeaders,
} from '../authSecurity';
import { enforceIdentifierRateLimit, enforceIpRateLimit } from '../rateLimitHttp';
import { RATE_LIMIT_POLICIES } from '../rateLimitPolicies';
import { sendJson } from '../middlewares/errorHandler';

const EVENT_PATH = '/api/v1/analytics/events';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SECTION_KEYS = new Set([
  'journal', 'analytics', 'calendar', 'settings',
]);

function pathnameOf(req: IncomingMessage): string {
  return new URL(req.url ?? '/', 'http://localhost').pathname;
}

export const analyticsRoutes: RouteHandler = async (
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppDependencies,
): Promise<boolean> => {
  if (pathnameOf(req) !== EVENT_PATH) return false;
  if (req.method !== 'POST') return false;

  const auth = deps.config.auth;
  const keys = deps.authKeys;
  if (auth === undefined || keys === undefined) {
    throw new AuthHttpError(503, 'AUTH_UNAVAILABLE', 'Authentication is unavailable');
  }

  setAuthResponseHeaders(res);
  requireExactOrigin(req, auth.allowedOrigins);
  await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.analyticsEventIp);

  const body = await readJsonStringObject(
    req,
    ['eventId', 'eventType', 'sectionKey'],
    ['eventId', 'eventType'],
  );
  if (!UUID_V4.test(body.eventId as string)) {
    throw new AuthHttpError(400, 'INVALID_REQUEST', 'Invalid analytics event');
  }

  const eventType = body.eventType;
  const sectionKey = body.sectionKey;
  if (
    (eventType === 'app_opened' && sectionKey !== undefined) ||
    (eventType === 'section_viewed' && (sectionKey === undefined || !SECTION_KEYS.has(sectionKey))) ||
    (eventType !== 'app_opened' && eventType !== 'section_viewed')
  ) {
    throw new AuthHttpError(400, 'INVALID_REQUEST', 'Invalid analytics event');
  }

  const authorization = readSingleHeader(req, 'authorization');
  const match = authorization === undefined ? null : /^Bearer ([A-Za-z0-9._~-]{1,8192})$/.exec(authorization);
  if (match === null) {
    throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  }

  let claims;
  try {
    claims = await verifyAccessToken(keys, auth, match[1] as string);
  } catch {
    throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  }

  await enforceIdentifierRateLimit(
    deps,
    RATE_LIMIT_POLICIES.analyticsEventSession,
    claims.sid,
  );

  const cookies = parseAuthCookies(req);
  const csrfHeader = readSingleHeader(req, 'x-csrf-token');

  const inserted = await withAccessRlsContext(
    deps.db.pool,
    claims.sub,
    claims.sid,
    keys.rlsContextKey,
    async (client, identity) => {
      const session = await client.query<{ csrf_nonce: Buffer | null }>(
        "SELECT csrf_nonce FROM app.sessions WHERE id = $1::uuid AND status = 'active'",
        [identity.sessionId],
      );
      const nonce = session.rows[0]?.csrf_nonce;
      if (
        nonce === undefined || nonce === null ||
        !verifySessionCsrfPair(keys, identity.sessionId, nonce, cookies.csrfToken, csrfHeader)
      ) {
        throw new AuthHttpError(403, 'CSRF_INVALID', 'Request verification failed');
      }

      await client.query('SAVEPOINT analytics_event_insert');
      try {
        await client.query(
          'INSERT INTO app.product_events ' +
          '(event_id, event_type, section_key, actor_user_id, session_id) ' +
          'VALUES ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid)',
          [body.eventId, eventType, sectionKey ?? null, identity.userId, identity.sessionId],
        );
        await client.query('RELEASE SAVEPOINT analytics_event_insert');
        return true;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT analytics_event_insert');
        await client.query('RELEASE SAVEPOINT analytics_event_insert');
        if ((error as { code?: string }).code === '23505') return false;
        throw error;
      }
    },
  );

  sendJson(res, 202, { accepted: inserted });
  return true;
};
