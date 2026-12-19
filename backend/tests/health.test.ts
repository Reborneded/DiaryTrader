import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { createApp } from '../src/app';
import type { AppConfig, AuthConfig } from '../src/config/env';
import type { Database } from '../src/db/pool';

const baseConfig: AppConfig = {
  nodeEnv: 'test',
  port: 0,
  logLevel: 'error',
  databaseUrl: 'postgres://user:pass@localhost:5432/db',
  dbPoolMax: 1,
};

function fakeDatabase(ready: boolean): Database {
  return {
    pool: {} as Pool,
    ping: async () => ready,
    close: async () => undefined,
  };
}

async function withServer(
  db: Database,
  fn: (baseUrl: string) => Promise<void>,
  config: AppConfig = baseConfig,
): Promise<void> {
  const app = createApp({ config, db });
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

test('GET /health returns 200 with a coarse status only', async () => {
  await withServer(fakeDatabase(true), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});

test('GET /ready returns 200 when the database is reachable', async () => {
  await withServer(fakeDatabase(true), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/ready`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ready' });
  });
});

test('GET /ready returns 503 when the database is unreachable', async () => {
  await withServer(fakeDatabase(false), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/ready`);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { status: 'not_ready' });
  });
});

test('unknown route returns a uniform 404 JSON body', async () => {
  await withServer(fakeDatabase(true), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), {
      code: 'NOT_FOUND',
      message: 'Resource not found',
    });
  });
});


test('HTTP boundary rejects malformed forwarded chains from a trusted proxy', async () => {
  const config: AppConfig = {
    ...baseConfig,
    auth: { trustedProxyCidrs: ['127.0.0.1/32'] } as unknown as AuthConfig,
  };

  await withServer(fakeDatabase(true), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { 'X-Forwarded-For': '203.0.113.1, 198.51.100.2' },
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      code: 'INVALID_CLIENT_ADDRESS',
      message: 'Malformed forwarded client address',
    });
  }, config);
});

test('HTTP boundary ignores spoofed forwarding chains from untrusted peers', async () => {
  await withServer(fakeDatabase(true), async (baseUrl) => {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { 'X-Forwarded-For': '203.0.113.1, 198.51.100.2' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  });
});
