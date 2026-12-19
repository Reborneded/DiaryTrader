import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { createApp } from '../src/app';
import type { AppConfig } from '../src/config/env';
import type { Database } from '../src/db/pool';
import type { Logger } from '../src/lib/logger';
import { SIMULATED_INTERNAL_MESSAGE } from '../src/http/routes/test';
import { RateLimitExceededError } from '../src/auth/rateLimiter';
import { errorHandler } from '../src/http/middlewares/errorHandler';

const baseConfig: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  logLevel: 'error',
  databaseUrl: 'postgres://user:pass@localhost:5432/db',
  dbPoolMax: 1,
};

function fakeDatabase(): Database {
  return {
    pool: {} as Pool,
    ping: async () => true,
    close: async () => undefined,
  };
}

interface CapturingLogger {
  logger: Logger;
  lines: string[];
}

function capturingLogger(): CapturingLogger {
  const lines: string[] = [];
  const record = (message: string, meta?: Record<string, unknown>): void => {
    lines.push(meta === undefined ? message : `${message} ${JSON.stringify(meta)}`);
  };
  return {
    lines,
    logger: { debug: record, info: record, warn: record, error: record },
  };
}

async function withServer(
  config: AppConfig,
  logger: Logger,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = createApp({ config, db: fakeDatabase(), logger });
  const server = http.createServer((req, res) => {
    void app(req, res);
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('rate-limit response includes a standard Retry-After header', () => {
  const headers = new Map<string, string>();
  let statusCode = 0;
  let body = '';
  const response = {
    headersSent: false,
    set statusCode(value: number) { statusCode = value; },
    setHeader(name: string, value: string) { headers.set(name.toLowerCase(), value); },
    end(value?: string) { body = value ?? ''; },
  } as unknown as http.ServerResponse;

  errorHandler(new RateLimitExceededError(17), {} as http.IncomingMessage, response);
  assert.equal(statusCode, 429);
  assert.equal(headers.get('retry-after'), '17');
  assert.equal(headers.get('cache-control'), 'no-store');
  assert.deepEqual(JSON.parse(body), { code: 'RATE_LIMITED', message: 'Too many requests' });
});

test('internal error yields 500 with a safe JSON body and no leaked internals', async () => {
  const { logger, lines } = capturingLogger();
  const clientSecret = 'client-supplied-secret-8f3c1a';

  await withServer(baseConfig, logger, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/__test__/error`, {
      headers: { 'x-secret': clientSecret },
    });

    assert.equal(res.status, 500);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);

    const raw = await res.text();
    const body = JSON.parse(raw) as Record<string, unknown>;

    // Safe, uniform error shape.
    assert.deepEqual(body, {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });

    // No internal message, stack trace, file paths or module names.
    assert.doesNotMatch(raw, new RegExp(SIMULATED_INTERNAL_MESSAGE));
    assert.doesNotMatch(raw, /\bat\s+\w+/);
    assert.doesNotMatch(raw, /\.ts\b/);
    assert.doesNotMatch(raw, /node_modules/);
    assert.doesNotMatch(raw, /Error\b/);
    assert.doesNotMatch(raw, new RegExp(clientSecret));
  });

  // The error was logged server-side...
  assert.ok(lines.length > 0, 'expected the error to be logged');
  const joined = lines.join('\n');
  assert.match(joined, new RegExp(SIMULATED_INTERNAL_MESSAGE));

  // ...without leaking the client-supplied secret.
  assert.doesNotMatch(joined, new RegExp(clientSecret));
});

test('test-only route is not reachable outside the test environment', async () => {
  const { logger } = capturingLogger();
  const productionLikeConfig: AppConfig = { ...baseConfig, nodeEnv: 'development' };

  await withServer(productionLikeConfig, logger, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/__test__/error`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), {
      code: 'NOT_FOUND',
      message: 'Resource not found',
    });
  });
});
