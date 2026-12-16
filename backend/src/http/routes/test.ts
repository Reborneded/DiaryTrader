/**
 * Test-only routes.
 *
 * Registered by the router ONLY when config.nodeEnv === 'test'. In any other
 * environment these routes are never added, so they cannot be reached in
 * production. They exist purely to exercise the centralized error handling
 * with a real HTTP request.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDependencies } from '../../app';
import type { RouteHandler } from './index';

/** Internal message that must never reach the client. */
export const SIMULATED_INTERNAL_MESSAGE = 'simulated internal failure';

export const testRoutes: RouteHandler = (
  req: IncomingMessage,
  _res: ServerResponse,
  _deps: AppDependencies,
): boolean => {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/__test__/error') {
    throw new Error(SIMULATED_INTERNAL_MESSAGE);
  }

  return false;
};
