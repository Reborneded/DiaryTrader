import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import type { Database } from '../src/db/pool';
import {
  assertRuntimeRoleIsRestricted,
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

function fakeDb(role: RoleRow | undefined, ownedTables: number): Database {
  return {
    pool: {
      query: async (text: string) => {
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

test('a restricted role owning no tables passes the guard', async () => {
  await assertRuntimeRoleIsRestricted(fakeDb(restrictedRole(), 0));
});

test('SUPERUSER is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb(restrictedRole({ rolsuper: true }), 0)),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /SUPERUSER/);
      return true;
    },
  );
});

test('BYPASSRLS is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb(restrictedRole({ rolbypassrls: true }), 0)),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /BYPASSRLS/);
      return true;
    },
  );
});

test('CREATEDB is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb(restrictedRole({ rolcreatedb: true }), 0)),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /CREATEDB/);
      return true;
    },
  );
});

test('CREATEROLE is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb(restrictedRole({ rolcreaterole: true }), 0)),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /CREATEROLE/);
      return true;
    },
  );
});

test('a role owning tables is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb(restrictedRole(), 3)),
    (error: unknown) => {
      assert.ok(error instanceof InsecureRuntimeRoleError);
      assert.match((error as Error).message, /own application tables/);
      return true;
    },
  );
});

test('an undetermined role is rejected', async () => {
  await assert.rejects(
    () => assertRuntimeRoleIsRestricted(fakeDb(undefined, 0)),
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
