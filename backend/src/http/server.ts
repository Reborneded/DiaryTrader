/**
 * HTTP server construction.
 */

import http from 'node:http';
import type { AppDependencies } from '../app';
import { createApp } from '../app';

export function createServer(deps: AppDependencies): http.Server {
  const handle = createApp(deps);

  return http.createServer((req, res) => {
    void handle(req, res);
  });
}
