/**
 * Bounded operator-side cleanup for expired shared rate-limit counters.
 *
 * This command uses only the dedicated maintenance connection. The runtime app_api
 * role cannot execute cleanup_expired or access the counters table.
 * A scheduler should inject MAINTENANCE_DATABASE_URL from a secret store and
 * invoke the compiled command; do not put owner credentials in the API
 * container or commit them to source control.
 */

import { createPool } from './pool';

const DEFAULT_BATCH_SIZE = 1000;
const MAX_BATCH_SIZE = 10000;
const DEFAULT_MAX_BATCHES = 10;
const MAX_BATCHES = 100;

function readBoundedInteger(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(name + ' must be an integer between ' + minimum + ' and ' + maximum);
  }
  return value;
}

async function main(): Promise<void> {
  const connectionString = process.env.MAINTENANCE_DATABASE_URL;
  if (
    connectionString === undefined ||
    !(connectionString.startsWith('postgres://') || connectionString.startsWith('postgresql://'))
  ) {
    throw new Error('MAINTENANCE_DATABASE_URL is required for dedicated cleanup');
  }

  const batchSize = readBoundedInteger(
    'RATE_LIMIT_CLEANUP_BATCH_SIZE',
    DEFAULT_BATCH_SIZE,
    1,
    MAX_BATCH_SIZE,
  );
  const maxBatches = readBoundedInteger(
    'RATE_LIMIT_CLEANUP_MAX_BATCHES',
    DEFAULT_MAX_BATCHES,
    1,
    MAX_BATCHES,
  );
  const pool = createPool(connectionString, 1);

  try {
    const identity = await pool.query<{ current_user: string }>('SELECT current_user');
    if (identity.rows[0]?.current_user !== 'app_maintenance') {
      throw new Error('Rate-limit cleanup connection must use app_maintenance');
    }

    let totalDeleted = 0;
    let batchesRun = 0;
    for (; batchesRun < maxBatches; batchesRun += 1) {
      const result = await pool.query<{ deleted: number }>(
        'SELECT app_rate_limit.cleanup_expired($1)::integer AS deleted',
        [batchSize],
      );
      const deleted = result.rows[0]?.deleted;
      if (!Number.isSafeInteger(deleted) || deleted < 0 || deleted > batchSize) {
        throw new Error('PostgreSQL returned an invalid cleanup count');
      }
      totalDeleted += deleted;
      if (deleted < batchSize) {
        batchesRun += 1;
        break;
      }
    }

    console.log(
      'Rate-limit cleanup complete: deleted=' + totalDeleted +
      ', batches=' + batchesRun +
      ', batch_size=' + batchSize +
      ', limit_reached=' + (batchesRun === maxBatches && totalDeleted === batchSize * maxBatches),
    );
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  // Avoid logging driver errors that may contain connection details.
  console.error('Rate-limit cleanup failed. Check the operator-side database configuration and logs.');
  process.exitCode = 1;
});
