/**
 * Fallback handler for unmatched routes.
 * Returns a uniform 404 JSON body without exposing routing internals.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJson } from './errorHandler';

export function notFoundHandler(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Resource not found' });
}
