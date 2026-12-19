/**
 * Application factory.
 *
 * Wires routing and centralized error handling into a single request handler
 * that can be attached to any Node.js HTTP server.
 *
 * Server-side error logging records the exception for operators but NEVER
 * request data (headers, query, body), so client-supplied secrets cannot leak
 * into logs.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthKeys } from './auth/keys';
import type { AppConfig } from './config/env';
import type { Database } from './db/pool';
import type { Logger } from './lib/logger';
import type { Client as MinioClient } from 'minio';
import { createRouter } from './http/routes';
import { errorHandler } from './http/middlewares/errorHandler';
import { notFoundHandler } from './http/middlewares/notFound';
import { resolveRequestClientAddress } from './http/clientAddress';

export interface AppDependencies {
  readonly config: AppConfig;
  readonly db: Database;
  readonly authKeys?: AuthKeys;
  readonly objectStorage?: MinioClient;
  readonly logger?: Logger;
}

export type RequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>;

export function createApp(deps: AppDependencies): RequestHandler {
  const router = createRouter(deps);

  return async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      // Resolve the client address once at the HTTP boundary. Every route and
      // security control reads this cached, proxy-validated value.
      resolveRequestClientAddress(req, deps.config.auth?.trustedProxyCidrs ?? []);
      const handled = await router(req, res);
      if (!handled) {
        notFoundHandler(req, res);
      }
    } catch (error) {
      // Log for operators only. No request data is included.
      deps.logger?.error('request failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      errorHandler(error, req, res);
    }
  };
}
