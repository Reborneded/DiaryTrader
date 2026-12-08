/**
 * PostgreSQL connection pool.
 *
 * S0 scope: only establishes connectivity and exposes a liveness/readiness
 * probe. No business tables, no queries against domain data.
 */

import { Pool } from 'pg';
import type { AppConfig } from '../config/env';

export interface Database {
  /** Returns true if a trivial query succeeds against the database. */
  ping(): Promise<boolean>;
  /** Closes the underlying pool. */
  close(): Promise<void>;
  /** The raw pool, for later stages (migrations, repositories). */
  readonly pool: Pool;
}

export function createDatabase(config: AppConfig): Database {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  });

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
