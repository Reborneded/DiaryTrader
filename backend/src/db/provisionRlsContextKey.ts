/**
 * One-shot provisioning of the private PostgreSQL RLS context signing key.
 *
 * Run only after migrations, using the dedicated app_owner connection. The
 * key is read from the process environment and is never logged or passed in
 * command-line arguments. Existing key IDs are immutable: rotation requires a
 * new key ID and a separately reviewed retirement of the old key.
 */
import { timingSafeEqual } from 'node:crypto';
import { loadMigrationConfig } from './migrationConfig';
import { loadRlsContextKeyConfig } from './rlsContextKeyConfig';
import { createPool } from './pool';

async function main(): Promise<void> {
  const database = loadMigrationConfig();
  const { keyId, secret } = loadRlsContextKeyConfig();
  const pool = createPool(database.connectionString, 1);

  try {
    const client = await pool.connect();
    let transactionStarted = false;
    try {
      const identity = await client.query<{ current_user: string }>('SELECT current_user');
      if (identity.rows[0]?.current_user !== 'app_owner') {
        throw new Error('RLS key provisioning requires the app_owner database role');
      }

      await client.query('BEGIN');
      transactionStarted = true;
      const existing = await client.query<{ secret: Buffer; not_after: Date | null }>(
        'SELECT secret, not_after FROM app_private.rls_context_keys WHERE key_id = $1 FOR UPDATE',
        [keyId],
      );
      const row = existing.rows[0];

      if (row !== undefined) {
        if (
          !Buffer.isBuffer(row.secret) ||
          row.secret.length !== secret.length ||
          !timingSafeEqual(row.secret, secret) ||
          (row.not_after !== null && row.not_after.getTime() <= Date.now())
        ) {
          throw new Error('The key ID already exists with different or expired key material; use a new key ID');
        }
        await client.query('COMMIT');
        transactionStarted = false;
        console.log('RLS context key is already provisioned and active.');
      } else {
        await client.query(
          'INSERT INTO app_private.rls_context_keys (key_id, secret) VALUES ($1, $2)',
          [keyId, secret],
        );
        await client.query('COMMIT');
        transactionStarted = false;
        console.log('RLS context key provisioned successfully.');
      }
    } catch (error) {
      if (transactionStarted) {
        await client.query('ROLLBACK').catch(() => undefined);
      }
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error('RLS context key provisioning failed. Check the dedicated migration connection and key configuration.');
  process.exitCode = 1;
});
