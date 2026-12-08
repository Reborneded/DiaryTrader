/**
 * PostgreSQL connection pool.
 *
 * S1 scope: separates the runtime connection (app_api) from the migration
 * connection (app_owner). This module never uses admin or migration
 * credentials for the runtime pool.
 */

import { Pool } from 'pg';
import type { AppConfig } from '../config/env';

export interface Database {
  /** Returns true if a trivial query succeeds against the database. */
  ping(): Promise<boolean>;
  /** Closes the underlying pool. */
  close(): Promise<void>;
  /** The raw pool, for later stages (repositories). */
  readonly pool: Pool;
}

/** Creates a pool for an explicit connection string. */
export function createPool(connectionString: string, max: number): Pool {
  return new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });
}

/**
 * Creates the runtime database handle using the runtime connection string
 * (app_api) from the configuration.
 */
export function createDatabase(config: AppConfig): Database {
  const pool = createPool(config.databaseUrl, config.dbPoolMax);

  return {
    pool,
    async ping(): Promise<boolean> {
      try {
        await pool.query('SELECT 1');
        return true;
      } catch {
        return false;
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}
