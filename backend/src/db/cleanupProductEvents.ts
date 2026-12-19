/**
 * Bounded operator-side cleanup of raw product analytics events.
 * Requires the dedicated app_maintenance login; never uses runtime credentials.
 */
import { Client } from 'pg';

function positiveInteger(name: string, fallback: number, maximum: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(name + ' must be a positive integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(name + ' is outside the permitted range');
  }
  return value;
}

async function main(): Promise<void> {
  const connectionString = process.env.MAINTENANCE_DATABASE_URL;
  if (connectionString === undefined || connectionString.trim() === '') {
    throw new Error('MAINTENANCE_DATABASE_URL is required');
  }
  const batchSize = positiveInteger('PRODUCT_EVENT_CLEANUP_BATCH_SIZE', 1000, 10000);
  const maxBatches = positiveInteger('PRODUCT_EVENT_CLEANUP_MAX_BATCHES', 10, 100);
  const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const identity = await client.query<{ current_user: string }>('SELECT current_user');
    if (identity.rows[0]?.current_user !== 'app_maintenance') {
      throw new Error('Product event cleanup requires the app_maintenance database role');
    }
    let total = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const result = await client.query<{ deleted: number }>(
        'SELECT app.cleanup_expired_product_events($1::integer) AS deleted',
        [batchSize],
      );
      const deleted = result.rows[0]?.deleted;
      if (typeof deleted !== 'number' || deleted < 0 || deleted > batchSize) {
        throw new Error('Product event cleanup returned an invalid result');
      }
      total += deleted;
      if (deleted < batchSize) break;
    }
    process.stdout.write('Product analytics events deleted: ' + total + '\n');
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    'Product event cleanup failed: ' +
    (error instanceof Error ? error.message : 'unknown error') +
    '\n',
  );
  process.exitCode = 1;
});
