/**
 * Minimal, dependency-free router.
 *
 * A route handler receives the request, response and application dependencies,
 * and returns `true` if it handled the request. The router tries handlers in
 * order and reports whether any handler matched.
 *
 * Test-only routes are registered exclusively when config.nodeEnv === 'test',
 * so they are never reachable in production.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AppDependencies } from '../../app';
import { healthRoutes } from './health';
import { authRoutes } from './auth';
import { analyticsRoutes } from './analytics';
import { tradesRoutes } from './trades';
import { testRoutes } from './test';

export type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppDependencies,
) => Promise<boolean> | boolean;

export type Router = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

export function createRouter(deps: AppDependencies): Router {
  const routes: RouteHandler[] = [healthRoutes];

  if (deps.config.auth !== undefined && deps.authKeys !== undefined) {
    routes.push(authRoutes, analyticsRoutes, tradesRoutes);
  }

  if (deps.config.nodeEnv === 'test') {
    routes.push(testRoutes);
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    for (const route of routes) {
      if (await route(req, res, deps)) {
        return true;
      }
    }
    return false;
  };
}
