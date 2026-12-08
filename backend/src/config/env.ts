/**
 * Environment configuration loading and validation.
 *
 * Responsibilities:
 *  - read configuration exclusively from environment variables;
 *  - validate types and required values with clear, secret-free error messages;
 *  - fail fast on invalid configuration.
 *
 * Connection separation (S1):
 *  - DATABASE_URL            → runtime role (app_api)
 *  - MIGRATIONS_DATABASE_URL → migration role (app_owner)
 *  - ADMIN_DATABASE_URL      → bootstrap/admin role (setup only)
 *
 * No secrets are ever logged. Error messages never echo variable values.
 */

export type NodeEnv = 'development' | 'test' | 'production';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AppConfig {
  readonly nodeEnv: NodeEnv;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** Runtime connection (app_api). */
  readonly databaseUrl: string;
  /** Migration connection (app_owner). Optional for the runtime process. */
  readonly migrationsDatabaseUrl?: string;
  /** Bootstrap/admin connection. Optional; used only for role setup. */
  readonly adminDatabaseUrl?: string;
  readonly dbPoolMax: number;
}

export class ConfigError extends Error {
  public override readonly name = 'ConfigError';
}

const NODE_ENVS: readonly NodeEnv[] = ['development', 'test', 'production'];
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

function readString(env: NodeJS.ProcessEnv, name: string, problems: string[]): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    problems.push(`${name} is required`);
    return undefined;
  }
  return raw;
}

function readEnum<T extends string>(
  env: NodeJS.ProcessEnv,
  name: string,
  allowed: readonly T[],
  fallback: T,
  problems: string[],
): T {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = raw.trim() as T;
  if (!allowed.includes(value)) {
    problems.push(`${name} must be one of: ${allowed.join(', ')}`);
    return fallback;
  }
  return value;
}

function readInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer between ${min} and ${max}`);
    return fallback;
  }
  return value;
}

function isPostgresUrl(value: string): boolean {
  return value.startsWith('postgres://') || value.startsWith('postgresql://');
}

function readOptionalPostgresUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  problems: string[],
): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  if (!isPostgresUrl(raw)) {
    problems.push(`${name} must start with postgres:// or postgresql://`);
    return undefined;
  }
  return raw;
}

/**
 * Validates and returns the application configuration.
 * Throws {@link ConfigError} listing all detected problems.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const problems: string[] = [];

  const nodeEnv = readEnum(env, 'NODE_ENV', NODE_ENVS, 'development', problems);
  const logLevel = readEnum(env, 'LOG_LEVEL', LOG_LEVELS, 'info', problems);
  const port = readInt(env, 'PORT', 3001, 1, 65535, problems);
  const dbPoolMax = readInt(env, 'DB_POOL_MAX', 10, 1, 100, problems);

  const databaseUrl = readString(env, 'DATABASE_URL', problems);
  if (databaseUrl !== undefined && !isPostgresUrl(databaseUrl)) {
    problems.push('DATABASE_URL must start with postgres:// or postgresql://');
  }

  const migrationsDatabaseUrl = readOptionalPostgresUrl(env, 'MIGRATIONS_DATABASE_URL', problems);
  const adminDatabaseUrl = readOptionalPostgresUrl(env, 'ADMIN_DATABASE_URL', problems);

  // Enforce connection separation: privileged connections must not coincide
  // with the runtime connection.
  if (migrationsDatabaseUrl !== undefined && migrationsDatabaseUrl === databaseUrl) {
    problems.push('MIGRATIONS_DATABASE_URL must differ from DATABASE_URL');
  }
  if (adminDatabaseUrl !== undefined && adminDatabaseUrl === databaseUrl) {
    problems.push('ADMIN_DATABASE_URL must differ from DATABASE_URL');
  }

  if (problems.length > 0) {
    throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  }

  return {
    nodeEnv,
    port,
    logLevel,
    // Safe: validated above (present and valid scheme).
    databaseUrl: databaseUrl as string,
    migrationsDatabaseUrl,
    adminDatabaseUrl,
    dbPoolMax,
  };
}
