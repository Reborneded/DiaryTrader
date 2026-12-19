import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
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

test('production Compose keeps privileged database credentials out of the API service', async () => {
  const compose = await readFile(
    path.resolve(__dirname, '..', '..', 'docker-compose.production.yml'),
    'utf8',
  );
  const backendBlock = compose.match(/^ {2}backend:\n([\s\S]*?)(?=^ {2}migrate:)/m)?.[1];
  const migrateBlock = compose.match(/^ {2}migrate:\n([\s\S]*?)(?=^ {2}provision-rls-key:)/m)?.[1];
  const rlsKeyBlock = compose.match(/^ {2}provision-rls-key:\n([\s\S]*?)(?=^ {2}frontend:)/m)?.[1];

  assert.ok(backendBlock, 'backend service must exist');
  assert.ok(migrateBlock, 'one-shot migrate service must exist');
  assert.ok(rlsKeyBlock, 'one-shot RLS key provisioning service must exist');
  assert.match(backendBlock, /\.\/\.env\.production/);
  assert.doesNotMatch(
    backendBlock,
    /MIGRATIONS_DATABASE_URL|MAINTENANCE_DATABASE_URL|\.env\.migrations|\.env\.rls-key|\.env\.maintenance/,
  );
  assert.match(migrateBlock, /\.\/\.env\.migrations/);
  assert.doesNotMatch(migrateBlock, /\.env\.production|\.env\.rls-key|\.env\.maintenance/);
  assert.match(rlsKeyBlock, /\.\/\.env\.rls-key/);
  assert.doesNotMatch(rlsKeyBlock, /\.env\.production|\.env\.migrations|\.env\.maintenance/);

  const productionEnv = await readFile(
    path.resolve(__dirname, '..', '..', '.env.production.example'),
    'utf8',
  );
  assert.doesNotMatch(productionEnv, /MIGRATIONS_DATABASE_URL|MAINTENANCE_DATABASE_URL/);

  const migrationsEnv = await readFile(
    path.resolve(__dirname, '..', '..', '.env.migrations.example'),
    'utf8',
  );
  assert.match(migrationsEnv, /^MIGRATIONS_DATABASE_URL=postgres:\/\/app_owner:/m);
  assert.doesNotMatch(migrationsEnv, /(?:^|\n)DATABASE_URL=/);
  assert.doesNotMatch(migrationsEnv, /MAINTENANCE_DATABASE_URL/);

  const rlsKeyEnv = await readFile(
    path.resolve(__dirname, '..', '..', '.env.rls-key.example'),
    'utf8',
  );
  assert.match(rlsKeyEnv, /^MIGRATIONS_DATABASE_URL=postgres:\/\/app_owner:/m);
  assert.match(rlsKeyEnv, /^RLS_CONTEXT_HMAC_KEY_ID=/m);
  assert.match(rlsKeyEnv, /^RLS_CONTEXT_HMAC_KEY_BASE64=/m);
  assert.doesNotMatch(rlsKeyEnv, /(?:^|\n)DATABASE_URL=/);
});

test('bootstrap SQL uses valid, balanced dollar-quoted DO blocks', async () => {
  const files = [
    'db/bootstrap/01_roles.sql',
    'db/bootstrap/02_grants.sql',
    'db/bootstrap/03_migration_tracking.sql',
  ];

  for (const file of files) {
    const sql = await readFile(path.resolve(__dirname, '..', file), 'utf8');
    assert.doesNotMatch(
      sql,
      /^\s*DO\s+\$(?!\$|[A-Za-z_][A-Za-z0-9_]*\$)/m,
      `${file} contains a malformed DO dollar-quote delimiter`,
    );

    const blocks = [...sql.matchAll(/^\s*DO\s+(\$\$|\$[A-Za-z_][A-Za-z0-9_]*\$)/gm)];
    for (const block of blocks) {
      const delimiter = block[1];
      assert.ok(delimiter);
      const openingEnd = (block.index ?? 0) + block[0].length;
      assert.notEqual(
        sql.indexOf(delimiter, openingEnd),
        -1,
        `${file} has an unterminated DO block using ${delimiter}`,
      );
    }
  }
});
