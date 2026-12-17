import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import type { Database } from '../src/db/pool';
import {
  assertRuntimeRoleIsRestricted,
  EXPECTED_RUNTIME_ROLE,
  InsecureRuntimeRoleError,
} from '../src/db/guards';

interface RoleRow {
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
}

function restrictedRole(overrides: Partial<RoleRow> = {}): RoleRow {
  return {
    rolsuper: false,
    rolbypassrls: false,
    rolcreatedb: false,
    rolcreaterole: false,
    ...overrides,
  };
}

interface FakeDbOptions {
  currentUser?: string;
  role?: RoleRow | undefined;
  privilegedMemberships?: number;
  ownedTables?: number;
}

function fakeDb(options: FakeDbOptions = {}): Database {
  const {
    currentUser = EXPECTED_RUNTIME_ROLE,
    privilegedMemberships = 0,
    ownedTables = 0,
  } = options;

  const role = Object.prototype.hasOwnProperty.call(options, 'role')
    ? options.role
    : restrictedRole();

  return {
    pool: {
      query: async (text: string) => {
        if (text.includes('current_user AS current_user')) {
          return { rows: [{ current_user: currentUser }] };
        }
        if (text.includes('pg_auth_members')) {
          return { rows: [{ count: privilegedMemberships }] };
        }
        if (text.includes('pg_roles')) {
          return { rows: role === undefined ? [] : [role] };
        }
        if (text.includes('pg_tables')) {
          return { rows: [{ count: ownedTables }] };
        }
        return { rows: [] };
      },
    } as unknown as Pool,
    ping: async () => true,
    close: async () => undefined,
  };
}

test('a restricted app_api role owning no tables passes the guard', async () => {
  await assertRuntimeRoleIsRestricted(fakeDb());
});

test('a runtime role other than app_api is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ currentUser: 'app_owner' })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /must be "app_api"/);
      return true;
    },
  );
});

test('SUPERUSER is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ role: restrictedRole({ rolsuper: true }) })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /SUPERUSER/);
      return true;
    },
  );
});

test('BYPASSRLS is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ role: restrictedRole({ rolbypassrls: true }) })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /BYPASSRLS/);
      return true;
    },
  );
});

test('CREATEDB is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ role: restrictedRole({ rolcreatedb: true }) })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /CREATEDB/);
      return true;
    },
  );
});

test('CREATEROLE is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ role: restrictedRole({ rolcreaterole: true }) })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /CREATEROLE/);
      return true;
    },
  );
});

test('membership in a privileged role is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ privilegedMemberships: 1 })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /member of privileged roles/);
      return true;
    },
  );
});

test('a role owning tables is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ ownedTables: 3 })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /own application tables/);
      return true;
    },
  );
});

test('an undetermined role is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb({ role: undefined })),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /Unable to determine/);
      return true;
    },
  );
});

test('a database error during the check propagates (fail-closed)', async () => {
  const db: Database = {
    pool: {
      query: async () => {
        throw new Error('connection refused');
      },
    } as unknown as Pool,
    ping: async () => false,
    close: async () => undefined,
  };

  await assert.rejects(() => assertRuntimeRoleIsRestricted(db), /connection refused/);
});
