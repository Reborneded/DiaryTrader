/**
 * Runtime database-role safety guards (S1).
 *
 * The backend must run under a restricted role (app_api): not a superuser, no
 * BYPASSRLS, no CREATEDB/CREATEROLE, and owning no application tables. These
 * guards fail fast if the runtime connection accidentally uses a privileged or
 * migration role.
 */

import type { Database } from './pool';

export class InsecureRuntimeRoleError extends Error {
  public override readonly name = 'InsecureRuntimeRoleError';
}

interface RoleFlagsRow {
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
}

interface CountRow {
  count: number;
}

const ROLE_FLAGS_SQL =
  'SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user';

const OWNED_TABLES_SQL =
  "SELECT count(*)::int AS count FROM pg_tables " +
  "WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND tableowner = current_user";

/**
 * Verifies that the current role is restricted. Throws
 * {@link InsecureRuntimeRoleError} when the role has administrative privileges
 * or owns tables.
 */
export async function assertRuntimeRoleIsRestricted(db: Database): Promise<void> {
  const roleResult = await db.pool.query<RoleFlagsRow>(ROLE_FLAGS_SQL);
  const flags = roleResult.rows[0];

  if (flags === undefined) {
    throw new InsecureRuntimeRoleError('Unable to determine the current database role');
  }

  const privileges: string[] = [];
  if (flags.rolsuper) {
    privileges.push('SUPERUSER');
  }
  if (flags.rolbypassrls) {
    privileges.push('BYPASSRLS');
  }
  if (flags.rolcreatedb) {
    privileges.push('CREATEDB');
  }
  if (flags.rolcreaterole) {
    privileges.push('CREATEROLE');
  }
  if (privileges.length > 0) {
    throw new InsecureRuntimeRoleError(
      `Runtime role must not have privileges: ${privileges.join(', ')}`,
    );
  }

  const ownedResult = await db.pool.query<CountRow>(OWNED_TABLES_SQL);
  const owned = Number(ownedResult.rows[0]?.count ?? 0);
  if (owned > 0) {
    throw new InsecureRuntimeRoleError(
      `Runtime role must not own application tables (owns ${owned})`,
    );
  }
}
