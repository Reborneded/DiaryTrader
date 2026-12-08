/**
 * Process entry point.
 *
 * Loads and validates configuration, establishes the database pool, starts the
 * HTTP server and wires graceful shutdown on SIGINT/SIGTERM.
 */

import { loadConfig } from './config/env';
import { createDatabase } from './db/pool';
import { createServer } from './http/server';
import { createLogger } from './lib/logger';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = createDatabase(config);
  const server = createServer({ config, db, logger });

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
