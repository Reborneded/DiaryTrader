/**
 * Minimal configuration for the one-shot migration process.
 *
 * Migrations must receive only the dedicated app_owner connection. Do not use
 * the general application config loader here: it requires DATABASE_URL and
 * would unnecessarily expose app_api credentials to the migration container.
 */
export interface MigrationConfig {
  readonly connectionString: string;
  readonly poolMax: 1;
}

export class MigrationConfigError extends Error {
  public override readonly name = 'MigrationConfigError';
}

export function loadMigrationConfig(
  env: NodeJS.ProcessEnv = process.env,
): MigrationConfig {
  const connectionString = env.MIGRATIONS_DATABASE_URL?.trim();
  if (connectionString === undefined || connectionString === '') {
    throw new MigrationConfigError('MIGRATIONS_DATABASE_URL is required');
  }

  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new MigrationConfigError('MIGRATIONS_DATABASE_URL must be a valid PostgreSQL URL');
  }

  if (
    (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') ||
    url.hostname === '' ||
    url.pathname.length <= 1 ||
    url.username !== 'app_owner' ||
    url.password === ''
  ) {
    throw new MigrationConfigError(
      'MIGRATIONS_DATABASE_URL must identify the app_owner role and a database',
    );
  }

  return { connectionString, poolMax: 1 };
}
