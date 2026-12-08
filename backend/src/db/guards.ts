/**
 * Runtime database-role safety guards (S1).
 *
 * The backend must run under a restricted role (app_api): not a superuser, no
 * BYPASSRLS, no CREATEDB/CREATEROLE, owning no application tables, and a member
 * of no privileged/admin role. These guards fail fast if the runtime connection
 * accidentally uses a privileged, administrative or migration role.
 *
 * Fail-closed: any error (connection, query, or a negative check result) makes
 * {@link assertRuntimeRoleIsRestricted} throw, so startup is aborted.
 */

import type { Database } from './pool';

/** The only role the backend runtime is allowed to run as. */
export const EXPECTED_RUNTIME_ROLE = 'app_api';

export class InsecureRuntimeRoleError extends Error {
  public override readonly name = 'InsecureRuntimeRoleError';
}

interface CurrentUserRow {
  current_user: string;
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

const CURRENT_USER_SQL = 'SELECT current_user AS current_user';

const ROLE_FLAGS_SQL =
  'SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user';

/**
 * Counts privileged/admin roles the current role is a member of, INCLUDING
 * transitive membership (e.g. app_api -> role_x -> superuser). The recursive
 * CTE builds the transitive closure of the roles the current role belongs to.
 */
const PRIVILEGED_MEMBERSHIP_SQL =
  'WITH RECURSIVE memberships(roleid) AS ( ' +
  'SELECT m.roleid FROM pg_auth_members m ' +
  'JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user ' +
  'UNION ' +
  'SELECT m.roleid FROM pg_auth_members m ' +
  'JOIN memberships ms ON ms.roleid = m.member ) ' +
  'SELECT count(*)::int AS count ' +
  'FROM memberships ms ' +
  'JOIN pg_roles granted ON granted.oid = ms.roleid ' +
  'WHERE granted.rolsuper OR granted.rolbypassrls OR granted.rolcreatedb OR granted.rolcreaterole';

const OWNED_TABLES_SQL =
  "SELECT count(*)::int AS count FROM pg_tables " +
  "WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND tableowner = current_user";

/**
 * Verifies that the current role is the expected restricted runtime role.
 * Throws {@link InsecureRuntimeRoleError} when the role is not app_api, has
 * administrative privileges, belongs to a privileged role, or owns tables.
 */
export async function assertRuntimeRoleIsRestricted(db: Database): Promise<void> {
  // 1. The connection must actually be the runtime role.
  const currentUserResult = await db.pool.query<CurrentUserRow>(CURRENT_USER_SQL);
  const currentUser = currentUserResult.rows[0]?.current_user;
  if (currentUser === undefined) {
    throw new InsecureRuntimeRoleError('Unable to determine the current database role');
  }
  if (currentUser !== EXPECTED_RUNTIME_ROLE) {
    throw new InsecureRuntimeRoleError(
      `Runtime role must be "${EXPECTED_RUNTIME_ROLE}" (got "${currentUser}")`,
    );
  }

  // 2. The role must not carry administrative attributes.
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

  // 3. The role must not belong to any privileged/admin role.
  const membershipResult = await db.pool.query<CountRow>(PRIVILEGED_MEMBERSHIP_SQL);
  const privilegedMemberships = Number(membershipResult.rows[0]?.count ?? 0);
  if (privilegedMemberships > 0) {
    throw new InsecureRuntimeRoleError(
      `Runtime role must not be a member of privileged roles (found ${privilegedMemberships})`,
    );
  }

  // 4. The role must not own application tables.
  const ownedResult = await db.pool.query<CountRow>(OWNED_TABLES_SQL);
  const owned = Number(ownedResult.rows[0]?.count ?? 0);
  if (owned > 0) {
    throw new InsecureRuntimeRoleError(
      `Runtime role must not own application tables (owns ${owned})`,
    );
  }
}
