/**
 * Centralized error handling.
 *
 * Guarantees:
 *  - a single JSON error shape for all failures;
 *  - internal errors (5xx) never leak messages, stack traces, SQL or
 *    infrastructure details to the client.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

export interface HttpError extends Error {
  statusCode?: number;
  code?: string;
  retryAfterSeconds?: number;
}

export interface ErrorBody {
  code: string;
  message: string;
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  if (!res.headersSent) {
    res.statusCode = statusCode;
    res.setHeader('content-type', 'application/json; charset=utf-8');
  }
  res.end(JSON.stringify(body));
}

export function errorHandler(
  error: unknown,
  _req: IncomingMessage,
  res: ServerResponse,
): void {
  const err = (error ?? {}) as HttpError;
  const statusCode =
    typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode <= 599
      ? err.statusCode
      : 500;

  // Client errors may surface their message; server errors are always generic.
  if (
    statusCode === 429 &&
    !res.headersSent &&
    Number.isInteger(err.retryAfterSeconds) &&
    (err.retryAfterSeconds as number) >= 1 &&
    (err.retryAfterSeconds as number) <= 86400
  ) {
    res.setHeader('Retry-After', String(err.retryAfterSeconds));
    res.setHeader('Cache-Control', 'no-store');
  }

  const isClientError = statusCode < 500;
  const body: ErrorBody = {
    code: err.code ?? (isClientError ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    message: isClientError && err.message ? err.message : 'Internal server error',
  };

  sendJson(res, statusCode, body);
}
