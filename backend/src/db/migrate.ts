/**
 * Minimal, dependency-free SQL migration runner.
 *
 * Migration files live in the `migrations` directory and follow the naming
 * convention `<NNNN>_<name>.<direction>.sql` where direction is `up` or `down`.
 * Applied migrations are tracked in `app_meta.schema_migrations`.
 *
 * Connection separation (S1): migrations run under the MIGRATIONS_DATABASE_URL
 * connection (app_owner). The runtime DATABASE_URL (app_api) is never used here.
 *
 * Tracking table (S1): bookkeeping lives in the service schema `app_meta`
 * (owned by app_owner), not in `public`. Both `up` and `down` use the same
 * table. The schema is created here if it does not exist yet; a legacy
 * `public.schema_migrations` is moved by db/bootstrap/03_migration_tracking.sql.
 *
 * Usage:
 *   tsx src/db/migrate.ts up     # apply all pending migrations
 *   tsx src/db/migrate.ts down   # roll back the most recently applied migration
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { loadConfig } from '../config/env';
import { createPool } from './pool';
import { TRACKING_QUALIFIED_NAME, TRACKING_SCHEMA } from './tracking';

const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? path.resolve(process.cwd(), 'migrations');

type Direction = 'up' | 'down';

function migrationName(file: string, direction: Direction): string | undefined {
  const suffix = `.${direction}.sql`;
  if (!file.endsWith(suffix)) {
    return undefined;
  }
  return file.slice(0, -suffix.length);
}

async function listMigrations(direction: Direction): Promise<string[]> {
  const files = await readdir(MIGRATIONS_DIR);
  const names = files
    .map((file) => migrationName(file, direction))
    .filter((name): name is string => name !== undefined);
  return names.sort();
}

async function ensureTrackingTable(pool: Pool): Promise<void> {
  // The migration role owns this schema, so no CREATE on `public` is required.
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${TRACKING_SCHEMA}`);
  await pool.query(
    `CREATE TABLE IF NOT EXISTS ${TRACKING_QUALIFIED_NAME} (
       name text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
}

async function appliedMigrations(pool: Pool): Promise<string[]> {
  const result = await pool.query<{ name: string }>(
    `SELECT name FROM ${TRACKING_QUALIFIED_NAME} ORDER BY name`,
  );
  return result.rows.map((row) => row.name);
}

async function runUp(pool: Pool): Promise<string[]> {
  const all = await listMigrations('up');
  const applied = new Set(await appliedMigrations(pool));
  const executed: string[] = [];

  for (const name of all) {
    if (applied.has(name)) {
      continue;
    }
    const sql = await readFile(path.join(MIGRATIONS_DIR, `${name}.up.sql`), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(`INSERT INTO ${TRACKING_QUALIFIED_NAME} (name) VALUES ($1)`, [name]);
      await client.query('COMMIT');
      executed.push(name);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return executed;
}

async function runDown(pool: Pool): Promise<string[]> {
  const applied = await appliedMigrations(pool);
  const last = applied[applied.length - 1];
  if (last === undefined) {
    return [];
  }

  const sql = await readFile(path.join(MIGRATIONS_DIR, `${last}.down.sql`), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query(`DELETE FROM ${TRACKING_QUALIFIED_NAME} WHERE name = $1`, [last]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  return [last];
}

async function main(): Promise<void> {
  const direction = (process.argv[2] ?? 'up') as Direction;
  if (direction !== 'up' && direction !== 'down') {
    throw new Error(`Unknown migration direction: ${direction}. Use "up" or "down".`);
  }

  const config = loadConfig();
  const migrationsUrl = config.migrationsDatabaseUrl;
  if (migrationsUrl === undefined) {
    throw new Error(
      'MIGRATIONS_DATABASE_URL is required to run migrations (app_owner connection).',
    );
  }

  const pool = createPool(migrationsUrl, config.dbPoolMax);

  try {
    await ensureTrackingTable(pool);
    const executed = direction === 'up' ? await runUp(pool) : await runDown(pool);

    if (executed.length === 0) {
      console.log(`No migrations to ${direction}.`);
    } else {
      console.log(`Migration ${direction} applied: ${executed.join(', ')}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(
    `Migration failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
