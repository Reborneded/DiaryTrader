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
 * Concurrency: a session-level PostgreSQL advisory lock is held on one
 * dedicated client for the whole run. A second migrator fails without touching
 * migration history or executing migration SQL.
 *
 * Ordering: migration numbers define the canonical order; `applied_at` is
 * informational only. Applied history must be a contiguous prefix of the
 * validated file snapshot.
 *
 * Usage:
 *   tsx src/db/migrate.ts up     # apply all pending migrations
 *   tsx src/db/migrate.ts down   # roll back the most recently applied migration
 */

import path from 'node:path';
import { loadConfig } from '../config/env';
import { createPool } from './pool';
import { loadMigrationSnapshot } from './migrations/files';
import {
  formatMigrationError,
  runMigrationCommand,
} from './migrations/runner';

const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR ?? path.resolve(process.cwd(), 'migrations');

async function main(): Promise<void> {
  const direction = process.argv[2] ?? 'up';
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

  const snapshot = await loadMigrationSnapshot(MIGRATIONS_DIR);
  const executed = await runMigrationCommand({
    direction,
    snapshot,
    createPool: () => createPool(migrationsUrl, config.dbPoolMax),
  });

  if (executed.length === 0) {
    console.log(`No migrations to ${direction}.`);
  } else {
    console.log(`Migration ${direction} applied: ${executed.join(', ')}`);
  }
}

main().catch((error: unknown) => {
  console.error(formatMigrationError(error));
  process.exitCode = 1;
});
