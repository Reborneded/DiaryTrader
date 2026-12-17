/**
 * PostgreSQL migration execution.
 *
 * Locking: one dedicated PoolClient acquires a session-level advisory lock
 * before any history or migration SQL is read or written. The same client is
 * used for every subsequent database operation and for unlock/release.
 *
 * Ordering: migration names define the canonical order. `applied_at` is
 * informational only; applied history must be an exact prefix of the file
 * snapshot, so gaps and unknown/removed migrations fail closed.
 */

import type { Pool, PoolClient } from 'pg';
import { TRACKING_QUALIFIED_NAME } from '../tracking';
import type {
  Migration,
  MigrationDirection,
  MigrationSnapshot,
} from './files';

/**
 * Stable, documented session advisory-lock key:
 * 0x4449415259545244 ("DIARYTRD" in ASCII), decimal 4920535889820799556.
 *
 * It is deliberately constant and independent of paths, roles or process
 * settings: every migrator instance must use the same key for the same
 * PostgreSQL database. PostgreSQL scopes advisory locks to the database.
 */
export const MIGRATION_ADVISORY_LOCK_KEY = 0x4449415259545244n;

const LOCK_SQL = 'SELECT pg_try_advisory_lock($1::bigint) AS acquired';
const UNLOCK_SQL = 'SELECT pg_advisory_unlock($1::bigint) AS released';

export class MigrationLockError extends Error {
  public override readonly name = 'MigrationLockError';
}

export class MigrationHistoryError extends Error {
  public override readonly name = 'MigrationHistoryError';
}

export class MigrationExecutionError extends Error {
  public override readonly name = 'MigrationExecutionError';
  public readonly migrationName: string;
  public readonly rollbackError: unknown;
  public readonly rollbackSucceeded: boolean;

  constructor(
    migrationName: string,
    message: string,
    options: { cause: unknown; rollbackSucceeded: boolean; rollbackError?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.migrationName = migrationName;
    this.rollbackSucceeded = options.rollbackSucceeded;
    this.rollbackError = options.rollbackError;
  }
}

export class MigrationCommitUncertainError extends Error {
  public override readonly name = 'MigrationCommitUncertainError';
  public readonly migrationName: string;

  constructor(migrationName: string, cause: unknown) {
    super(
      `Migration "${migrationName}" COMMIT result is uncertain: ${errorMessage(cause)}. ` +
        'The transaction may or may not have been committed; connection destruction will be ' +
        'requested. Verify the tracking table and schema before retrying. Automatic ' +
        'retry is disabled.',
      { cause },
    );
    this.migrationName = migrationName;
  }
}

/** Preserves the primary failure while also reporting cleanup failures. */
export class MigrationCleanupError extends Error {
  public override readonly name = 'MigrationCleanupError';
  public readonly cleanupErrors: readonly unknown[];

  constructor(primary: unknown, cleanupErrors: readonly unknown[]) {
    super(
      `Migration failed: ${errorMessage(primary)}. Resource cleanup also failed: ` +
        cleanupErrors.map(errorMessage).join('; '),
      { cause: primary },
    );
    this.cleanupErrors = Object.freeze([...cleanupErrors]);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function combineErrors(
  hasPrimary: boolean,
  primary: unknown,
  cleanupErrors: readonly unknown[],
): unknown | undefined {
  if (hasPrimary) {
    return cleanupErrors.length === 0
      ? primary
      : new MigrationCleanupError(primary, cleanupErrors);
  }
  if (cleanupErrors.length === 0) {
    return undefined;
  }
  if (cleanupErrors.length === 1) {
    return cleanupErrors[0];
  }
  return new AggregateError(cleanupErrors, 'Multiple migration cleanup errors');
}

/**
 * Plans the work after validating applied history against the snapshot.
 *
 * The applied set must equal the first N snapshot entries. This simultaneously
 * rejects unknown/removed migrations and holes. The returned list is in
 * canonical order; for `down` it contains at most the last applied migration.
 */
export function planMigrations(
  snapshot: MigrationSnapshot,
  appliedNames: readonly string[],
  direction: MigrationDirection,
): Migration[] {
  const applied = new Set<string>();
  for (const name of appliedNames) {
    if (applied.has(name)) {
      throw new MigrationHistoryError(`Duplicate applied migration row: "${name}".`);
    }
    applied.add(name);
  }

  const known = new Set(snapshot.entries.map((migration) => migration.name));
  const unknown = [...applied].filter((name) => !known.has(name)).sort();
  if (unknown.length > 0) {
    throw new MigrationHistoryError(
      'Applied migrations have no matching files in the migrations directory: ' +
        `${unknown.join(', ')}. Refusing to continue.`,
    );
  }

  if (applied.size > snapshot.entries.length) {
    throw new MigrationHistoryError(
      'Applied migration history is longer than the migration file list. Refusing to continue.',
    );
  }

  for (let index = 0; index < applied.size; index += 1) {
    const expected = snapshot.entries[index] as Migration;
    if (!applied.has(expected.name)) {
      const found = [...applied].sort().join(', ');
      throw new MigrationHistoryError(
        `Applied migration history is not a contiguous prefix of the migration files: ` +
          `missing "${expected.name}" before later applied migrations (${found}). ` +
          'Refusing to continue.',
      );
    }
  }

  const prefixLength = applied.size;
  if (direction === 'up') {
    return snapshot.entries.slice(prefixLength);
  }
  if (prefixLength === 0) {
    return [];
  }
  return [snapshot.entries[prefixLength - 1] as Migration];
}

async function readAppliedMigrations(client: PoolClient): Promise<string[]> {
  const table = await client.query<{ table_name: string | null }>(
    'SELECT to_regclass($1)::text AS table_name',
    [TRACKING_QUALIFIED_NAME],
  );
  const row = table.rows[0];
  if (row === undefined) {
    throw new Error('PostgreSQL returned no result while checking the migration tracking table.');
  }
  if (row.table_name === null) {
    return [];
  }

  const result = await client.query<{ name: string }>(
    `SELECT name FROM ${TRACKING_QUALIFIED_NAME} ORDER BY name`,
  );
  return result.rows.map((entry) => entry.name);
}

async function ensureTrackingTable(client: PoolClient): Promise<void> {
  // The migration role owns this schema, so no CREATE on `public` is required.
  await client.query('CREATE SCHEMA IF NOT EXISTS app_meta');
  await client.query(
    `CREATE TABLE IF NOT EXISTS ${TRACKING_QUALIFIED_NAME} (
       name text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
}

async function executeOneMigration(
  client: PoolClient,
  migration: Migration,
  direction: MigrationDirection,
): Promise<void> {
  try {
    await client.query('BEGIN');
  } catch (error) {
    throw new MigrationExecutionError(
      migration.name,
      `Migration "${migration.name}" could not begin a transaction: ${errorMessage(error)}. ` +
        'Destruction of the connection will be requested.',
      { cause: error, rollbackSucceeded: false },
    );
  }

  try {
    await client.query(direction === 'up' ? migration.upSql : migration.downSql);
    if (direction === 'up') {
      await client.query(
        `INSERT INTO ${TRACKING_QUALIFIED_NAME} (name) VALUES ($1)`,
        [migration.name],
      );
    } else {
      const deleted = await client.query(
        `DELETE FROM ${TRACKING_QUALIFIED_NAME} WHERE name = $1`,
        [migration.name],
      );
      if (deleted.rowCount !== 1) {
        throw new Error(
          `Expected to remove one tracking row for "${migration.name}", removed ` +
            `${deleted.rowCount ?? 'unknown'}.`,
        );
      }
    }
  } catch (error) {
    let rollbackError: unknown;
    let rollbackSucceeded = false;
    try {
      await client.query('ROLLBACK');
      rollbackSucceeded = true;
    } catch (rollbackFailure) {
      rollbackError = rollbackFailure;
    }

    const message = rollbackSucceeded
      ? `Migration "${migration.name}" (${direction}) failed: ${errorMessage(error)}. ` +
        'Transaction rolled back.'
      : `Migration "${migration.name}" (${direction}) failed: ${errorMessage(error)}. ` +
        `ROLLBACK also failed: ${errorMessage(rollbackError)}. Transaction state is ` +
        'unknown; destruction of the connection will be requested.';
    throw new MigrationExecutionError(migration.name, message, {
      cause: error,
      rollbackSucceeded,
      ...(rollbackError === undefined ? {} : { rollbackError }),
    });
  }

  try {
    await client.query('COMMIT');
  } catch (error) {
    throw new MigrationCommitUncertainError(migration.name, error);
  }
}

/**
 * Runs migrations using the supplied pool. The caller owns pool.end().
 *
 * The advisory lock, all history reads/writes, tracking-table creation and
 * migration transactions use a single checked-out client. Unlock always happens
 * before a healthy client is returned to the pool. When the transaction or
 * unlock state cannot be confirmed, the runner calls release(true) once to
 * request destruction; pg-pool does not permit a second release attempt.
 */
export async function runMigrationsWithPool(options: {
  pool: Pool;
  snapshot: MigrationSnapshot;
  direction: MigrationDirection;
}): Promise<string[]> {
  const { pool, snapshot, direction } = options;
  let client: PoolClient | undefined;
  let lockHeld = false;
  let destroyClient = false;
  let hasPrimary = false;
  let primary: unknown;
  const cleanupErrors: unknown[] = [];
  const executed: string[] = [];

    try {
    client = await pool.connect();

    // A checked-out pg Client has no pg-pool idle error listener.
    // Handle unexpected client errors to prevent an unhandled EventEmitter
    // error and ensure the broken connection is never returned to the pool.
    client.on('error', () => {
      destroyClient = true;
    });

    let acquired: unknown;
    try {
      const lock = await client.query<{ acquired: boolean }>(LOCK_SQL, [
        MIGRATION_ADVISORY_LOCK_KEY.toString(),
      ]);
      acquired = lock.rows[0]?.acquired;
    } catch (error) {
      // The server may have granted the lock before the connection failed.
      // Destroying the session is the only way to guarantee its release.
      destroyClient = true;
      throw new MigrationLockError(
        `Could not acquire the migration advisory lock: ${errorMessage(error)}`,
        { cause: error },
      );
    }

    if (acquired === false) {
      throw new MigrationLockError(
        'Another migration process holds the PostgreSQL advisory lock for this database. ' +
          'Refusing to run concurrently.',
      );
    }
    if (acquired !== true) {
      destroyClient = true;
      throw new MigrationLockError(
        `PostgreSQL did not confirm the migration advisory lock (returned ${String(acquired)}). ` +
          'Refusing to run migrations.',
      );
    }
    lockHeld = true;

    // History is read and validated before creating even the tracking table.
    const applied = await readAppliedMigrations(client);
    const planned = planMigrations(snapshot, applied, direction);
    await ensureTrackingTable(client);

    for (const migration of planned) {
      try {
        await executeOneMigration(client, migration, direction);
      } catch (error) {
        if (error instanceof MigrationCommitUncertainError) {
          destroyClient = true;
        } else if (error instanceof MigrationExecutionError) {
          if (!error.rollbackSucceeded) {
            destroyClient = true;
          }
        } else {
          destroyClient = true;
        }
        throw error;
      }
      executed.push(migration.name);
    }
  } catch (error) {
    hasPrimary = true;
    primary = error;
    if (destroyClient) {
      // already marked by the failure path
    } else if (
      error instanceof MigrationHistoryError ||
      error instanceof MigrationLockError ||
      error instanceof MigrationExecutionError ||
      error instanceof MigrationCommitUncertainError
    ) {
      // Execution failures have already decided whether the client is reusable.
      // Validation and busy-lock failures leave the connection healthy.
    } else if (client !== undefined) {
      // Unknown database/query failure: do not risk returning a broken session.
      destroyClient = true;
    }
  }

  if (client !== undefined) {
    if (lockHeld && !destroyClient) {
      try {
        const unlock = await client.query<{ released: boolean }>(UNLOCK_SQL, [
          MIGRATION_ADVISORY_LOCK_KEY.toString(),
        ]);
        if (unlock.rows[0]?.released !== true) {
          cleanupErrors.push(
            new MigrationLockError(
              'PostgreSQL did not confirm release of the migration advisory lock.',
            ),
          );
          destroyClient = true;
        }
      } catch (error) {
        cleanupErrors.push(
          new MigrationLockError(
            `Could not release the migration advisory lock: ${errorMessage(error)}. ` +
              'Destruction of the connection will be requested to end the session.',
            { cause: error },
          ),
        );
        destroyClient = true;
      }
    }

    // pg-pool's release wrapper marks a client as released before invoking its
    // internal cleanup, so retrying release after an error is unsafe and can
    // trigger a double-release error. Record the cleanup failure once and keep
    // ownership with the pool/process shutdown path.
    try {
      client.release(destroyClient ? true : undefined);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  const combined = combineErrors(hasPrimary, primary, cleanupErrors);
  if (combined !== undefined) {
    throw combined;
  }
  return executed;
}

/**
 * Full command lifecycle: creates the pool, runs migrations and always closes
 * the pool. A pool shutdown failure is reported without replacing the primary
 * migration failure.
 */
export async function runMigrationCommand(options: {
  direction: MigrationDirection;
  snapshot: MigrationSnapshot;
  createPool: () => Pool;
}): Promise<string[]> {
  const pool = options.createPool();
  let hasPrimary = false;
  let primary: unknown;
  const cleanupErrors: unknown[] = [];
  let result: string[] = [];

  try {
    result = await runMigrationsWithPool({
      pool,
      snapshot: options.snapshot,
      direction: options.direction,
    });
  } catch (error) {
    hasPrimary = true;
    primary = error;
  }

  try {
    await pool.end();
  } catch (error) {
    cleanupErrors.push(error);
  }

  const combined = combineErrors(hasPrimary, primary, cleanupErrors);
  if (combined !== undefined) {
    throw combined;
  }
  return result;
}

/** Formats an error chain without losing the primary failure in CLI output. */
export function formatMigrationError(error: unknown): string {
  const lines: string[] = [];

  const visit = (value: unknown, prefix: string): void => {
    const label = value instanceof Error ? `${value.name}: ${value.message}` : String(value);
    lines.push(`${prefix}${label}`);
    if (value instanceof MigrationCleanupError) {
      value.cleanupErrors.forEach((cleanupError) => {
        visit(cleanupError, `${prefix}  cleanup: `);
      });
    } else if (value instanceof AggregateError) {
      value.errors.forEach((nestedError) => {
        visit(nestedError, `${prefix}  `);
      });
    } else if (value instanceof Error && value.cause !== undefined) {
      visit(value.cause, `${prefix}  cause: `);
    }
  };

  visit(error, '');
  return lines.join('\n');
}
