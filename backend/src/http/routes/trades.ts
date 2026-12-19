/**
 * Authenticated per-user trade journal API.
 * Ownership is derived only from the verified access token and transaction-bound RLS context.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { RouteHandler } from './index';
import type { AppDependencies } from '../../app';
import { verifyAccessToken } from '../../auth/jwt';
import { verifySessionCsrfPair } from '../../auth/csrf';
import { withAccessRlsContext } from '../../auth/sessionContext';
import { AuthHttpError, parseAuthCookies, readSingleHeader, requireExactOrigin, setAuthResponseHeaders } from '../authSecurity';
import { readJsonBody, assertAllowedFields } from '../jsonBody';
import { enforceIdentifierRateLimit, enforceIpRateLimit } from '../rateLimitHttp';
import { RATE_LIMIT_POLICIES } from '../rateLimitPolicies';
import { sendJson } from '../middlewares/errorHandler';
import { createPrivateReadUrl, deletePrivateObject, putPrivateJpeg } from '../../storage/objectStorage';

const COLLECTION_PATH = '/api/v1/trades';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMEFRAMES = new Set(['S5', 'S10', 'S15', 'S30', 'M1', 'M2', 'M3', 'M4', 'M5', 'M10', 'M15', 'M30', 'H1', 'H2', 'H4']);
const EXPIRATIONS = new Set(['S5', 'S10', 'S15', 'S30', 'M1', 'M2', 'M5']);
const BODY_MAX_BYTES = 7 * 1024 * 1024;
const SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;
const TRADE_FIELDS = [
  'platform', 'market', 'tradeType', 'asset', 'timeframe', 'expiration',
  'direction', 'amount', 'currency', 'result', 'reason', 'openedAt',
  'entryScreenshot', 'resultScreenshot', 'legacyId',
] as const;

interface TradeRow {
  id: string;
  user_id: string;
  legacy_id: string | null;
  platform: string;
  market: 'regular' | 'otc';
  trade_type: 'standard' | 'binary';
  asset: string;
  timeframe: string;
  expiration: string | null;
  direction: 'up' | 'down';
  amount: string | null;
  currency: string | null;
  result: 'win' | 'loss' | 'pending';
  reason: string;
  opened_at: Date;
  entry_screenshot_key: string | null;
  result_screenshot_key: string | null;
  created_at: Date;
  updated_at: Date;
}

interface TradeDto {
  id: string;
  userId: number;
  platform: string;
  market: 'regular' | 'otc';
  tradeType: 'standard' | 'binary';
  asset: string;
  timeframe: string;
  expiration?: string;
  direction: 'up' | 'down';
  amount?: number;
  currency?: string;
  result: 'win' | 'loss' | 'pending';
  reason: string;
  openedAt: string;
  entryScreenshot?: string;
  resultScreenshot?: string;
  createdAt: string;
  updatedAt: string;
}

interface NormalizedFields {
  platform?: string;
  market?: 'regular' | 'otc';
  tradeType?: 'standard' | 'binary';
  asset?: string;
  timeframe?: string;
  expiration?: string | null;
  direction?: 'up' | 'down';
  amount?: number | null;
  currency?: string | null;
  result?: 'win' | 'loss' | 'pending';
  reason?: string;
  openedAt?: Date;
  entryScreenshot?: Buffer | null;
  resultScreenshot?: Buffer | null;
}

function pathnameOf(req: IncomingMessage): string {
  return new URL(req.url ?? '/', 'http://localhost').pathname;
}

function routeId(path: string): string | undefined {
  return /^\/api\/v1\/trades\/([0-9a-f-]+)$/i.exec(path)?.[1];
}

function badRequest(): never {
  throw new AuthHttpError(400, 'INVALID_REQUEST', 'Invalid trade data');
}

function screenshotBuffer(value: unknown): Buffer | null {
  if (value === null) return null;
  if (typeof value !== 'string') badRequest();
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (match === null) badRequest();
  const encoded = match[1] as string;
  const data = Buffer.from(encoded, 'base64');
  if (
    data.length < 4 || data.length > SCREENSHOT_MAX_BYTES ||
    data.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '') ||
    data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff ||
    data[data.length - 2] !== 0xff || data[data.length - 1] !== 0xd9
  ) badRequest();
  return data;
}

function validateFields(body: Record<string, unknown>, partial: boolean): NormalizedFields {
  assertAllowedFields(body, partial ? TRADE_FIELDS.filter((field) => field !== 'legacyId') : TRADE_FIELDS);
  if (partial && Object.keys(body).length === 0) badRequest();
  const out: NormalizedFields = {};

  const stringField = (key: string, max: number, required = false): string | undefined => {
    const value = body[key];
    if (value === undefined && !required) return undefined;
    if (typeof value !== 'string' || value.length > max || (required && value.trim() === '')) badRequest();
    return value;
  };

  const platform = stringField('platform', 100);
  if (platform !== undefined) out.platform = platform.trim();
  const market = stringField('market', 16);
  if (market !== undefined) {
    if (market !== 'regular' && market !== 'otc') badRequest();
    out.market = market;
  }
  const tradeType = stringField('tradeType', 16);
  if (tradeType !== undefined) {
    if (tradeType !== 'standard' && tradeType !== 'binary') badRequest();
    out.tradeType = tradeType;
  }
  const asset = stringField('asset', 40, !partial);
  if (asset !== undefined) out.asset = asset.trim().toUpperCase();
  const timeframe = stringField('timeframe', 8);
  if (timeframe !== undefined) {
    if (!TIMEFRAMES.has(timeframe)) badRequest();
    out.timeframe = timeframe;
  }
  if (body.expiration !== undefined) {
    if (body.expiration === null) out.expiration = null;
    else if (typeof body.expiration === 'string' && EXPIRATIONS.has(body.expiration)) out.expiration = body.expiration;
    else badRequest();
  }
  const direction = stringField('direction', 8);
  if (direction !== undefined) {
    if (direction !== 'up' && direction !== 'down') badRequest();
    out.direction = direction;
  }
  if (body.amount !== undefined) {
    if (body.amount === null) out.amount = null;
    else if (typeof body.amount === 'number' && Number.isFinite(body.amount) && body.amount >= 0 && body.amount <= 999_999_999_999.99 && Number(body.amount.toFixed(8)) === body.amount) out.amount = body.amount;
    else badRequest();
  }
  if (body.currency !== undefined) {
    if (body.currency === null) out.currency = null;
    else if (typeof body.currency === 'string' && /^[A-Z0-9]{2,8}$/.test(body.currency)) out.currency = body.currency;
    else badRequest();
  }
  const result = stringField('result', 16);
  if (result !== undefined) {
    if (result !== 'win' && result !== 'loss' && result !== 'pending') badRequest();
    out.result = result;
  }
  const reason = stringField('reason', 2000);
  if (reason !== undefined) out.reason = reason;
  const openedAt = stringField('openedAt', 64);
  if (openedAt !== undefined) {
    const parsed = new Date(openedAt);
    if (Number.isNaN(parsed.getTime())) badRequest();
    out.openedAt = parsed;
  }
  for (const key of ['entryScreenshot', 'resultScreenshot'] as const) {
    if (body[key] !== undefined) out[key] = screenshotBuffer(body[key]);
  }
  if (!partial) {
    if (
      out.market === undefined || out.tradeType === undefined || out.asset === undefined ||
      out.timeframe === undefined || out.direction === undefined || out.result === undefined ||
      out.openedAt === undefined
    ) badRequest();
    if (out.tradeType === 'standard' && out.expiration != null) badRequest();
  }
  return out;
}

function requireStorage(deps: AppDependencies) {
  if (deps.objectStorage === undefined || deps.config.objectStorage === undefined) {
    throw new AuthHttpError(503, 'STORAGE_UNAVAILABLE', 'Screenshot storage is unavailable');
  }
  return { client: deps.objectStorage, bucket: deps.config.objectStorage.bucket };
}

async function saveScreenshot(
  deps: AppDependencies,
  userId: string,
  tradeId: string,
  kind: 'entry' | 'result',
  data: Buffer,
): Promise<string> {
  const storage = requireStorage(deps);
  const key = userId + '/' + tradeId + '/' + kind + '/' + randomUUID() + '.jpg';
  await putPrivateJpeg(storage.client, storage.bucket, key, data);
  return key;
}

async function toDto(row: TradeRow, deps: AppDependencies, telegramUserId: string): Promise<TradeDto> {
  const dto: TradeDto = {
    id: row.id,
    userId: Number(telegramUserId),
    platform: row.platform,
    market: row.market,
    tradeType: row.trade_type,
    asset: row.asset,
    timeframe: row.timeframe,
    direction: row.direction,
    result: row.result,
    reason: row.reason,
    openedAt: row.opened_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
  if (row.expiration !== null) dto.expiration = row.expiration;
  if (row.amount !== null) dto.amount = Number(row.amount);
  if (row.currency !== null) dto.currency = row.currency;
  if (row.entry_screenshot_key !== null || row.result_screenshot_key !== null) {
    const storage = requireStorage(deps);
    if (row.entry_screenshot_key !== null) {
      dto.entryScreenshot = await createPrivateReadUrl(storage.client, storage.bucket, row.entry_screenshot_key);
    }
    if (row.result_screenshot_key !== null) {
      dto.resultScreenshot = await createPrivateReadUrl(storage.client, storage.bucket, row.result_screenshot_key);
    }
  }
  return dto;
}

async function verifyCsrf(
  client: PoolClient,
  identity: { sessionId: string },
  deps: AppDependencies,
  req: IncomingMessage,
): Promise<void> {
  const keys = deps.authKeys;
  if (keys === undefined) throw new AuthHttpError(503, 'AUTH_UNAVAILABLE', 'Authentication is unavailable');
  const session = await client.query<{ csrf_nonce: Buffer | null }>(
    "SELECT csrf_nonce FROM app.sessions WHERE id = $1::uuid AND status = 'active'",
    [identity.sessionId],
  );
  const nonce = session.rows[0]?.csrf_nonce;
  const cookies = parseAuthCookies(req);
  if (
    nonce === undefined || nonce === null ||
    !verifySessionCsrfPair(keys, identity.sessionId, nonce, cookies.csrfToken, readSingleHeader(req, 'x-csrf-token'))
  ) {
    throw new AuthHttpError(403, 'CSRF_INVALID', 'Request verification failed');
  }
}

async function withAuthenticatedRequest<T>(
  req: IncomingMessage,
  deps: AppDependencies,
  mutation: boolean,
  work: (client: PoolClient, identity: { userId: string; sessionId: string; telegramUserId: string }) => Promise<T>,
  prepare?: () => Promise<void>,
): Promise<T> {
  const auth = deps.config.auth;
  const keys = deps.authKeys;
  if (auth === undefined || keys === undefined) {
    throw new AuthHttpError(503, 'AUTH_UNAVAILABLE', 'Authentication is unavailable');
  }
  if (mutation) requireExactOrigin(req, auth.allowedOrigins);
  await enforceIpRateLimit(req, deps, RATE_LIMIT_POLICIES.tradesIp);

  const authorization = readSingleHeader(req, 'authorization');
  const match = authorization === undefined ? null : /^Bearer ([A-Za-z0-9._~-]{1,8192})$/.exec(authorization);
  if (match === null) throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');

  let claims;
  try {
    claims = await verifyAccessToken(keys, auth, match[1] as string);
  } catch {
    throw new AuthHttpError(401, 'UNAUTHENTICATED', 'Authentication required');
  }
  await enforceIdentifierRateLimit(deps, RATE_LIMIT_POLICIES.tradesSession, claims.sid);
  if (prepare !== undefined) await prepare();

  return withAccessRlsContext(deps.db.pool, claims.sub, claims.sid, keys.rlsContextKey, async (client, identity) => {
    if (mutation) await verifyCsrf(client, identity, deps, req);
    return work(client, identity);
  });
}

async function findOwnedTrade(client: PoolClient, id: string): Promise<TradeRow | undefined> {
  const result = await client.query<TradeRow>('SELECT * FROM app.trades WHERE id = $1::uuid', [id]);
  return result.rows[0];
}

export const tradesRoutes: RouteHandler = async (
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppDependencies,
): Promise<boolean> => {
  const path = pathnameOf(req);
  const id = routeId(path);
  if (path !== COLLECTION_PATH && !(id !== undefined && UUID.test(id))) return false;
  const method = req.method ?? 'GET';
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) return false;
  if ((path === COLLECTION_PATH && method !== 'GET' && method !== 'POST') ||
      (id !== undefined && method === 'POST')) return false;

  setAuthResponseHeaders(res);

  if (method === 'GET') {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const limitRaw = url.searchParams.get('limit') ?? '50';
    const offsetRaw = url.searchParams.get('offset') ?? '0';
    if (!/^(?:[1-9][0-9]?|100)$/.test(limitRaw) || !/^(?:0|[1-9][0-9]{0,4})$/.test(offsetRaw)) {
      throw new AuthHttpError(400, 'INVALID_REQUEST', 'Invalid pagination');
    }
    const limit = Number(limitRaw);
    const offset = Number(offsetRaw);
    const result = await withAuthenticatedRequest(req, deps, false, async (client, identity) => {
      if (id !== undefined) {
        const row = await findOwnedTrade(client, id);
        return row === undefined ? null : await toDto(row, deps, identity.telegramUserId);
      }
      const rows = await client.query<TradeRow>(
        'SELECT * FROM app.trades ORDER BY opened_at DESC, id DESC LIMIT $1 OFFSET $2',
        [limit, offset],
      );
      const items = await Promise.all(rows.rows.map((row) => toDto(row, deps, identity.telegramUserId)));
      return { items, limit, offset };
    });
    if (id !== undefined && result === null) {
      sendJson(res, 404, { code: 'TRADE_NOT_FOUND', message: 'Trade not found' });
    } else {
      sendJson(res, 200, result);
    }
    return true;
  }

  if (method === 'POST') {
    let preparedFields: NormalizedFields | undefined;
    let legacyId: string | undefined;
    const result = await withAuthenticatedRequest(req, deps, true, async (client, identity) => {
      const tradeFields = preparedFields;
      if (tradeFields === undefined) throw new Error('Trade request was not prepared');
      const fields = tradeFields;
      if (legacyId !== undefined) {
        const existing = await client.query<TradeRow>('SELECT * FROM app.trades WHERE legacy_id = $1 LIMIT 1', [legacyId]);
        if (existing.rows[0] !== undefined) {
          return await toDto(existing.rows[0], deps, identity.telegramUserId);
        }
      }

      const tradeId = randomUUID();
      const uploaded: string[] = [];
      try {
        const entryKey = fields.entryScreenshot instanceof Buffer
          ? await saveScreenshot(deps, identity.userId, tradeId, 'entry', fields.entryScreenshot)
          : null;
        if (entryKey !== null) uploaded.push(entryKey);
        const resultKey = fields.resultScreenshot instanceof Buffer
          ? await saveScreenshot(deps, identity.userId, tradeId, 'result', fields.resultScreenshot)
          : null;
        if (resultKey !== null) uploaded.push(resultKey);

        const inserted = await client.query<TradeRow>(
          'INSERT INTO app.trades (id, user_id, legacy_id, platform, market, trade_type, asset, timeframe, expiration, direction, amount, currency, result, reason, opened_at, entry_screenshot_key, result_screenshot_key) ' +
          'VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) ' +
          'ON CONFLICT (user_id, legacy_id) WHERE legacy_id IS NOT NULL DO NOTHING RETURNING *',
          [
            tradeId, identity.userId, typeof legacyId === 'string' ? legacyId : null,
            fields.platform ?? '', fields.market, fields.tradeType, fields.asset, fields.timeframe,
            fields.expiration ?? null, fields.direction, fields.amount ?? null, fields.currency ?? null,
            fields.result, fields.reason ?? '', fields.openedAt, entryKey, resultKey,
          ],
        );
        let row = inserted.rows[0];
        if (row === undefined && typeof legacyId === 'string') {
          const duplicate = await client.query<TradeRow>('SELECT * FROM app.trades WHERE legacy_id = $1', [legacyId]);
          row = duplicate.rows[0];
        }
        if (row === undefined) throw new Error('Trade insert returned no row');
        if (row.id !== tradeId && uploaded.length > 0) {
          const storage = requireStorage(deps);
          await Promise.all(uploaded.map((key) => deletePrivateObject(storage.client, storage.bucket, key)));
        }
        return await toDto(row, deps, identity.telegramUserId);
      } catch (error) {
        if (uploaded.length > 0 && deps.objectStorage !== undefined && deps.config.objectStorage !== undefined) {
          await Promise.all(uploaded.map((key) => deletePrivateObject(deps.objectStorage!, deps.config.objectStorage!.bucket, key).catch(() => undefined)));
        }
        throw error;
      }
    }, async () => {
      const body = await readJsonBody(req, BODY_MAX_BYTES);
      preparedFields = validateFields(body, false);
      const rawLegacyId = body.legacyId;
      if (rawLegacyId !== undefined && (typeof rawLegacyId !== 'string' || rawLegacyId.length < 1 || rawLegacyId.length > 128)) badRequest();
      legacyId = typeof rawLegacyId === 'string' ? rawLegacyId : undefined;
    });
    sendJson(res, 201, result);
    return true;
  }

  if (method === 'PATCH' && id !== undefined) {
    let preparedFields: NormalizedFields | undefined;
    const uploaded: string[] = [];
    let obsolete: string[] = [];
    try {
      const result = await withAuthenticatedRequest(req, deps, true, async (client, identity) => {
        const tradeFields = preparedFields;
        if (tradeFields === undefined) throw new Error('Trade request was not prepared');
        const fields = tradeFields;
        const current = await findOwnedTrade(client, id);
        if (current === undefined) return null;

        let entryKey = current.entry_screenshot_key;
        let resultKey = current.result_screenshot_key;
        if (fields.entryScreenshot !== undefined) {
          if (fields.entryScreenshot === null) entryKey = null;
          else {
            entryKey = await saveScreenshot(deps, identity.userId, id, 'entry', fields.entryScreenshot);
            uploaded.push(entryKey);
          }
        }
        if (fields.resultScreenshot !== undefined) {
          if (fields.resultScreenshot === null) resultKey = null;
          else {
            resultKey = await saveScreenshot(deps, identity.userId, id, 'result', fields.resultScreenshot);
            uploaded.push(resultKey);
          }
        }

        const nextTradeType = fields.tradeType ?? current.trade_type;
        const nextExpiration = fields.expiration === undefined ? current.expiration : fields.expiration;
        if (nextTradeType === 'standard' && nextExpiration !== null) badRequest();

        const values = [
          fields.platform ?? current.platform, fields.market ?? current.market,
          fields.tradeType ?? current.trade_type, fields.asset ?? current.asset,
          fields.timeframe ?? current.timeframe,
          fields.expiration === undefined ? current.expiration : fields.expiration,
          fields.direction ?? current.direction,
          fields.amount === undefined ? current.amount : fields.amount,
          fields.currency === undefined ? current.currency : fields.currency,
          fields.result ?? current.result, fields.reason ?? current.reason,
          fields.openedAt ?? current.opened_at, entryKey, resultKey, id,
        ];
        const updated = await client.query<TradeRow>(
          'UPDATE app.trades SET platform = $1, market = $2, trade_type = $3, asset = $4, timeframe = $5, ' +
          'expiration = $6, direction = $7, amount = $8, currency = $9, result = $10, reason = $11, ' +
          'opened_at = $12, entry_screenshot_key = $13, result_screenshot_key = $14, updated_at = clock_timestamp() ' +
          'WHERE id = $15::uuid RETURNING *',
          values,
        );
        const row = updated.rows[0];
        if (row === undefined) return null;
        if (current.entry_screenshot_key !== null && current.entry_screenshot_key !== entryKey) obsolete.push(current.entry_screenshot_key);
        if (current.result_screenshot_key !== null && current.result_screenshot_key !== resultKey) obsolete.push(current.result_screenshot_key);
        return await toDto(row, deps, identity.telegramUserId);
      }, async () => {
        const body = await readJsonBody(req, BODY_MAX_BYTES);
        preparedFields = validateFields(body, true);
      });
      if (result === null) {
        if (uploaded.length > 0 && deps.objectStorage !== undefined && deps.config.objectStorage !== undefined) {
          await Promise.all(uploaded.map((key) => deletePrivateObject(deps.objectStorage!, deps.config.objectStorage!.bucket, key).catch(() => undefined)));
        }
        sendJson(res, 404, { code: 'TRADE_NOT_FOUND', message: 'Trade not found' });
      } else {
        if (obsolete.length > 0 && deps.objectStorage !== undefined && deps.config.objectStorage !== undefined) {
          await Promise.all(obsolete.map((key) => deletePrivateObject(deps.objectStorage!, deps.config.objectStorage!.bucket, key).catch(() => undefined)));
        }
        sendJson(res, 200, result);
      }
    } catch (error) {
      if (uploaded.length > 0 && deps.objectStorage !== undefined && deps.config.objectStorage !== undefined) {
        await Promise.all(uploaded.map((key) => deletePrivateObject(deps.objectStorage!, deps.config.objectStorage!.bucket, key).catch(() => undefined)));
      }
      throw error;
    }
    return true;
  }

  if (method === 'DELETE' && id !== undefined) {
    const deleted = await withAuthenticatedRequest(req, deps, true, async (client) => {
      const current = await findOwnedTrade(client, id);
      if (current === undefined) return null;
      await client.query('DELETE FROM app.trades WHERE id = $1::uuid', [id]);
      return [current.entry_screenshot_key, current.result_screenshot_key].filter((key): key is string => key !== null);
    });
    if (deleted === null) {
      sendJson(res, 404, { code: 'TRADE_NOT_FOUND', message: 'Trade not found' });
    } else {
      if (deleted.length > 0 && deps.objectStorage !== undefined && deps.config.objectStorage !== undefined) {
        await Promise.all(deleted.map((key) => deletePrivateObject(deps.objectStorage!, deps.config.objectStorage!.bucket, key).catch(() => undefined)));
      }
      sendJson(res, 200, { deleted: true });
    }
    return true;
  }

  return false;
};
