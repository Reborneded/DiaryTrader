/**
 * Process entry point.
 *
 * Loads and validates configuration, establishes the database pool, starts the
 * HTTP server and wires graceful shutdown on SIGINT/SIGTERM.
 */

import { assertAuthConfigured, assertObjectStorageConfigured, loadConfig } from './config/env';
import { loadAuthKeys } from './auth/keys';
import { createDatabase } from './db/pool';
import { assertRuntimeRoleIsRestricted } from './db/guards';
import { createServer } from './http/server';
import { createLogger } from './lib/logger';
import { assertObjectStorageBucket, createObjectStorage } from './storage/objectStorage';

async function main(): Promise<void> {
  const config = loadConfig();
  const authConfig =
    config.nodeEnv === 'production' ? assertAuthConfigured(config) : config.auth;
  const authKeys = authConfig === undefined ? undefined : await loadAuthKeys(authConfig);
  const objectStorageConfig = config.nodeEnv === 'production'
    ? assertObjectStorageConfigured(config)
    : config.objectStorage;
  const objectStorage = objectStorageConfig === undefined
    ? undefined
    : createObjectStorage(objectStorageConfig);
  if (objectStorage !== undefined && objectStorageConfig !== undefined) {
    await assertObjectStorageBucket(objectStorage, objectStorageConfig.bucket);
  }

  const logger = createLogger(config.logLevel);
  const db = createDatabase(config);

  // Fail closed: the backend must NOT start unless the runtime role is
  // verifiably restricted. Any connection, query or privilege-check error
  // aborts startup. This check is independent of the /health and /ready
  // endpoints and must not be conflated with them.
  await assertRuntimeRoleIsRestricted(db);

  const server = createServer({
    config,
    db,
    logger,
    ...(authKeys === undefined ? {} : { authKeys }),
    ...(objectStorage === undefined ? {} : { objectStorage }),
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => {
      server.off('error', reject);
      resolve();
    });
  });

  logger.info('backend started', { nodeEnv: config.nodeEnv, port: config.port });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info('shutting down', { signal });

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await db.close();
    logger.info('shutdown complete');
  };

  const handleSignal = (signal: string): void => {
    void shutdown(signal)
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        logger.error('shutdown failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(
    `Fatal startup error: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
