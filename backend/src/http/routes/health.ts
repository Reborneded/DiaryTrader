/**
 * Health and readiness endpoints.
 *
 * Security: responses intentionally expose only a coarse status. They never
 * reveal versions, hostnames, connection strings, dependency names or any
 * other infrastructure detail.
 *
 *  - GET /health  → liveness: the process is running (no dependencies touched).
 *  - GET /ready   → readiness: the process can reach its database.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDependencies } from '../../app';
import type { RouteHandler } from './index';
import { sendJson } from '../middlewares/errorHandler';

function pathnameOf(req: IncomingMessage): string {
  const url = new URL(req.url ?? '/', 'http://localhost');
  return url.pathname;
}

export const healthRoutes: RouteHandler = async (
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppDependencies,
): Promise<boolean> => {
  const pathname = pathnameOf(req);

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return true;
  }

  if (req.method === 'GET' && pathname === '/ready') {
    const ready = await deps.db.ping();
    sendJson(res, ready ? 200 : 503, { status: ready ? 'ready' : 'not_ready' });
    return true;
  }

  return false;
};
