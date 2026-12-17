import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import {
  TRACKING_QUALIFIED_NAME,
  TRACKING_SCHEMA,
  TRACKING_TABLE,
} from '../src/db/tracking';
import {
  loadMigrationSnapshot,
  MigrationFileError,
  type Migration,
  type MigrationSnapshot,
} from '../src/db/migrations/files';
import {
  formatMigrationError,
  MIGRATION_ADVISORY_LOCK_KEY,
  MigrationCleanupError,
  MigrationCommitUncertainError,
  MigrationExecutionError,
  MigrationHistoryError,
  MigrationLockError,
  planMigrations,
  runMigrationCommand,
  runMigrationsWithPool,
} from '../src/db/migrations/runner';

interface QueryCall {
  sql: string;
  params: readonly unknown[] | undefined;
}

interface QueryResult {
  rows?: Array<Record<string, unknown>>;
  rowCount?: number | null;
}

type QueryHandler = (
  sql: string,
  params: readonly unknown[] | undefined,
) => QueryResult | undefined | Promise<QueryResult | undefined>;

interface FakePool {
  pool: Pool;
  calls: QueryCall[];
  releases: Array<Error | boolean | undefined>;
  releaseAttempts: Array<Error | boolean | undefined>;
  connectCalls: () => number;
  endCalls: () => number;
  emitClientError: (error: Error) => void;
}

function fakePool(
  options: {
    applied?: string[];
    tableExists?: boolean;
    onQuery?: QueryHandler;
    connectError?: Error;
    endError?: Error;
    releaseError?: Error;
  } = {},
): FakePool {
  const calls: QueryCall[] = [];
  const releases: Array<Error | boolean | undefined> = [];
  const releaseAttempts: Array<Error | boolean | undefined> = [];
  let connects = 0;
  let ends = 0;
  const applied = options.applied ?? [];

  const query = async (
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }> => {
    calls.push({ sql, params });
    const custom = await options.onQuery?.(sql, params);
    if (custom !== undefined) {
      return { rows: custom.rows ?? [], rowCount: custom.rowCount ?? null };
    }

    if (sql.includes('pg_try_advisory_lock')) {
      return { rows: [{ acquired: true }], rowCount: null };
    }
    if (sql.includes('pg_advisory_unlock')) {
      return { rows: [{ released: true }], rowCount: null };
    }
    if (sql.includes('to_regclass')) {
      const exists = options.tableExists ?? applied.length > 0;
      return {
        rows: [{ table_name: exists ? TRACKING_QUALIFIED_NAME : null }],
        rowCount: null,
      };
    }
    if (sql.includes('SELECT name FROM')) {
      return { rows: applied.map((name) => ({ name })), rowCount: null };
    }
    if (sql.includes('DELETE FROM')) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: null };
  };

  const client = new EventEmitter();

  Object.assign(client, {
    query,
    release(error?: Error | boolean): void {
      releaseAttempts.push(error);
      if (options.releaseError !== undefined) {
        throw options.releaseError;
      }
      releases.push(error);
    },
  });

  const pool = {
    async connect() {
      connects += 1;
      if (options.connectError !== undefined) {
        throw options.connectError;
      }
      return client;
    },
    async end() {
      ends += 1;
      if (options.endError !== undefined) {
        throw options.endError;
      }
    },
  } as unknown as Pool;

  return {
    pool,
    calls,
    releases,
    releaseAttempts,
    connectCalls: () => connects,
    endCalls: () => ends,
    emitClientError: (error) => client.emit('error', error),
  };
}

function snapshotOf(names: readonly string[]): MigrationSnapshot {
  const entries: Migration[] = names.map((name, index) => ({
    name,
    number: index + 1,
    upFile: `${name}.up.sql`,
    downFile: `${name}.down.sql`,
    upSql: `UP ${name}`,
    downSql: `DOWN ${name}`,
  }));
  const byName = new Map(entries.map((migration) => [migration.name, migration]));
  return {
    entries,
    get(name: string): Migration | undefined {
      return byName.get(name);
    },
  };
}

async function withMigrationFiles(
  files: Record<string, string>,
  run: (directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'diary-migrations-'));
  try {
    await Promise.all(
      Object.entries(files).map(([name, content]) =>
        writeFile(path.join(directory, name), content, 'utf8'),
      ),
    );
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function validPair(name: string, up = `-- ${name} up`, down = `-- ${name} down`) {
  return {
    [`${name}.up.sql`]: up,
    [`${name}.down.sql`]: down,
  };
}

test('migration tracking table lives in the app_meta schema', () => {
  assert.equal(TRACKING_SCHEMA, 'app_meta');
  assert.equal(TRACKING_TABLE, 'schema_migrations');
  assert.equal(TRACKING_QUALIFIED_NAME, 'app_meta.schema_migrations');
});

test('the tracking table is not in the public schema', () => {
  assert.notEqual(TRACKING_SCHEMA, 'public');
  assert.equal(TRACKING_QUALIFIED_NAME.startsWith('public.'), false);
});

test('a valid snapshot pairs files in numeric order and keeps contents immutable', async () => {
  await withMigrationFiles(
    {
      ...validPair('0002_second', 'SELECT 2;', 'SELECT -2;'),
      ...validPair('0001_first', 'SELECT 1;', 'SELECT -1;'),
      'README.md': 'ignored',
    },
    async (directory) => {
      const snapshot = await loadMigrationSnapshot(directory);
      assert.deepEqual(
        snapshot.entries.map((migration) => migration.name),
        ['0001_first', '0002_second'],
      );
      assert.equal(snapshot.entries[0]?.upSql, 'SELECT 1;');
      assert.equal(snapshot.entries[0]?.downSql, 'SELECT -1;');
      assert.equal(snapshot.get('0002_second')?.upSql, 'SELECT 2;');
      assert.equal(Object.isFrozen(snapshot), true);
      assert.equal(Object.isFrozen(snapshot.entries), true);

      // The loaded snapshot does not change when files do.
      await writeFile(path.join(directory, '0001_first.up.sql'), 'CHANGED', 'utf8');
      assert.equal(snapshot.get('0001_first')?.upSql, 'SELECT 1;');
    },
  );
});

test('a missing down file is reported with the migration name', async () => {
  await withMigrationFiles(
    { '0001_first.up.sql': 'SELECT 1;' },
    async (directory) => {
      await assert.rejects(
        () => loadMigrationSnapshot(directory),
        (error: unknown) => {
          assert.ok(error instanceof MigrationFileError);
          assert.match((error as Error).message, /0001_first/);
          assert.match((error as Error).message, /no \.down\.sql file/);
          return true;
        },
      );
    },
  );
});

test('unknown SQL files and malformed migration names are rejected', async () => {
  await withMigrationFiles(
    {
      ...validPair('0001_first'),
      'seed.sql': 'SELECT 1;',
      '0002_Bad-Name.up.sql': 'SELECT 1;',
      '0002_Bad-Name.down.sql': 'SELECT 1;',
    },
    async (directory) => {
      await assert.rejects(
        () => loadMigrationSnapshot(directory),
        (error: unknown) => {
          assert.ok(error instanceof MigrationFileError);
          assert.match((error as Error).message, /Unknown SQL file "seed\.sql"/);
          assert.match((error as Error).message, /Invalid migration file name/);
          return true;
        },
      );
    },
  );
});

test('duplicate numbers and gaps are rejected', async () => {
  await withMigrationFiles(
    {
      ...validPair('0001_first'),
      ...validPair('0001_duplicate'),
    },
    async (directory) => {
      await assert.rejects(
        () => loadMigrationSnapshot(directory),
        /Duplicate migration number 0001/,
      );
    },
  );

  await withMigrationFiles(
    {
      ...validPair('0001_first'),
      ...validPair('0003_third'),
    },
    async (directory) => {
      await assert.rejects(
        () => loadMigrationSnapshot(directory),
        /numbering must be contiguous from 0001/,
      );
    },
  );
});

test('history validation rejects unknown, missing and out-of-order migrations', () => {
  assert.throws(
    () => planMigrations(snapshotOf(['0001_first']), ['0001_first', '0002_removed'], 'up'),
    (error: unknown) => {
      assert.ok(error instanceof MigrationHistoryError);
      assert.match((error as Error).message, /0002_removed/);
      return true;
    },
  );

  assert.throws(
    () => planMigrations(snapshotOf(['0001_first', '0002_second']), ['0002_second'], 'up'),
    (error: unknown) => {
      assert.ok(error instanceof MigrationHistoryError);
      assert.match((error as Error).message, /missing "0001_first"/);
      return true;
    },
  );

  assert.throws(
    () =>
      planMigrations(snapshotOf(['0001_first', '0002_second']), ['0001_first', '0002_removed'], 'up'),
    /0002_removed/,
  );

  assert.throws(
    () =>
      planMigrations(
        snapshotOf(['0001_first', '0002_second', '0003_third']),
        ['0001_first', '0003_third'],
        'up',
      ),
    /missing "0002_second"/,
  );
});

test('up applies only the pending suffix in canonical order', () => {
  const planned = planMigrations(
    snapshotOf(['0001_first', '0002_second', '0003_third']),
    ['0001_first', '0002_second'],
    'up',
  );
  assert.deepEqual(
    planned.map((migration) => migration.name),
    ['0003_third'],
  );
});

test('down uses canonical order, not applied_at or applied row order', () => {
  const snapshot = snapshotOf(['0001_first', '0002_second', '0003_third']);
  const planned = planMigrations(snapshot, ['0003_third', '0001_first', '0002_second'], 'down');
  assert.deepEqual(
    planned.map((migration) => migration.name),
    ['0003_third'],
  );

  assert.deepEqual(planMigrations(snapshotOf(['0001_first']), [], 'down'), []);
});

test('a busy advisory lock stops before history, DDL or migration SQL', async () => {
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: false }] };
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationLockError);
      assert.match((error as Error).message, /Another migration process/);
      return true;
    },
  );

  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0]?.sql ?? '', /pg_try_advisory_lock/);
  assert.deepEqual(fake.calls[0]?.params, [MIGRATION_ADVISORY_LOCK_KEY_VALUE]);
  assert.deepEqual(fake.releases, [undefined]);
});

test('the advisory lock must be confirmed explicitly as true', async () => {
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: null }] };
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first']),
        direction: 'up',
      }),
    /did not confirm the migration advisory lock/,
  );

  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.releases, [true]);
});

test('the same client holds the lock through history, DDL, migration and unlock', async () => {
  const fake = fakePool({ applied: ['0001_first'] });
  const executed = await runMigrationsWithPool({
    pool: fake.pool,
    snapshot: snapshotOf(['0001_first', '0002_second']),
    direction: 'up',
  });

  assert.deepEqual(executed, ['0002_second']);
  assert.equal(fake.connectCalls(), 1);
  assert.deepEqual(fake.releases, [undefined]);
  const sql = fake.calls.map((call) => call.sql);
  assert.match(sql[0] ?? '', /pg_try_advisory_lock/);
  assert.match(sql.at(-1) ?? '', /pg_advisory_unlock/);
  assert.equal(sql.filter((text) => text.includes('pg_try_advisory_lock')).length, 1);
  assert.equal(sql.filter((text) => text.includes('pg_advisory_unlock')).length, 1);
  assert.ok(sql.some((text) => text.includes('CREATE TABLE IF NOT EXISTS')));
  assert.ok(sql.includes('BEGIN'));
  assert.ok(sql.includes('UP 0002_second'));
  assert.ok(sql.some((text) => text.includes('INSERT INTO')));
  assert.ok(sql.includes('COMMIT'));
  assert.equal(sql.some((text) => text.includes('DOWN ')), false);
});

test('down rolls back the highest canonical migration and removes its row', async () => {
  const fake = fakePool({ applied: ['0001_first', '0002_second'] });
  const executed = await runMigrationsWithPool({
    pool: fake.pool,
    snapshot: snapshotOf(['0001_first', '0002_second', '0003_third']),
    direction: 'down',
  });

  assert.deepEqual(executed, ['0002_second']);
  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.includes('DOWN 0002_second'));
  assert.equal(sql.some((text) => text.includes('UP ')), false);
  const deleteCall = fake.calls.find((call) => call.sql.includes('DELETE FROM'));
  assert.deepEqual(deleteCall?.params, ['0002_second']);
  assert.ok(
    sql.findIndex((text) => text === 'DOWN 0002_second') <
      sql.findIndex((text) => text.includes('DELETE FROM')),
  );
  assert.ok(
    sql.findIndex((text) => text.includes('DELETE FROM')) <
      sql.findIndex((text) => text === 'COMMIT'),
  );
  assert.equal(sql.at(-1)?.includes('pg_advisory_unlock'), true);
});

test('invalid applied history stops before DDL and releases lock and client', async () => {
  const fake = fakePool({ applied: ['0002_second'], tableExists: true });
  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first', '0002_second']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationHistoryError);
      assert.match((error as Error).message, /missing "0001_first"/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.equal(sql.some((text) => text.includes('CREATE ')), false);
  assert.equal(sql.some((text) => text.includes('BEGIN')), false);
  assert.equal(sql.at(-1)?.includes('pg_advisory_unlock'), true);
  assert.deepEqual(fake.releases, [undefined]);
});

test('a failed migration is rolled back without replacing the original error', async () => {
  const original = new Error('syntax error in migration');
  const fake = fakePool({
    applied: ['0001_first'],
    onQuery: (sql) => {
      if (sql.includes('UP 0002_second')) {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first', '0002_second']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationExecutionError);
      assert.equal(error.cause, original);
      assert.equal(error.rollbackSucceeded, true);
      assert.match(error.message, /syntax error in migration/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.includes('ROLLBACK'));
  assert.equal(sql.some((text) => text.includes('INSERT INTO')), false);
  assert.equal(sql.some((text) => text.includes('COMMIT')), false);
  assert.equal(sql.at(-1)?.includes('pg_advisory_unlock'), true);
  assert.deepEqual(fake.releases, [undefined]);
});

test('a ROLLBACK failure keeps the original error and destroys the client', async () => {
  const original = new Error('migration SQL failed');
  const rollbackFailure = new Error('connection terminated during rollback');
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('UP 0001_first')) {
        throw original;
      }
      if (sql === 'ROLLBACK') {
        throw rollbackFailure;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationExecutionError);
      assert.equal(error.cause, original);
      assert.equal(error.rollbackSucceeded, false);
      assert.equal(error.rollbackError, rollbackFailure);
      assert.match(error.message, /migration SQL failed/);
      assert.match(error.message, /ROLLBACK also failed/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), false);
  assert.deepEqual(fake.releases, [true]);
});

test('an ambiguous COMMIT is explicit, is not retried and destroys the client', async () => {
  const commitError = new Error('connection lost while awaiting COMMIT');
  const fake = fakePool({
    applied: ['0001_first'],
    onQuery: (sql) => {
      if (sql === 'COMMIT') {
        throw commitError;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first', '0002_second']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationCommitUncertainError);
      assert.equal(error.cause, commitError);
      assert.match(error.message, /COMMIT result is uncertain/);
      assert.match(error.message, /Automatic retry is disabled/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.equal(sql.filter((text) => text === 'BEGIN').length, 1);
  assert.equal(sql.filter((text) => text.includes('UP 0002_second')).length, 1);
  assert.equal(sql.includes('ROLLBACK'), false);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), false);
  assert.deepEqual(fake.releases, [true]);
});


test('a client error event during COMMIT is handled and destroys the client', async () => {
  const connectionError = new Error('Connection terminated unexpectedly');

  let fake: FakePool;

  fake = fakePool({
    applied: ['0001_first'],
    onQuery: (sql) => {
      if (sql === 'COMMIT') {
        assert.doesNotThrow(() => {
          fake.emitClientError(connectionError);
        });

        throw connectionError;
      }

      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first', '0002_second']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationCommitUncertainError);
      assert.equal(error.cause, connectionError);
      assert.match(error.message, /COMMIT result is uncertain/);
      assert.match(error.message, /Automatic retry is disabled/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);

  assert.equal(sql.filter((text) => text === 'BEGIN').length, 1);
  assert.equal(sql.filter((text) => text === 'COMMIT').length, 1);
  assert.equal(
    sql.filter((text) => text.includes('UP 0002_second')).length,
    1,
  );
  assert.equal(sql.includes('ROLLBACK'), false);
  assert.equal(
    sql.some((text) => text.includes('pg_advisory_unlock')),
    false,
  );
  assert.deepEqual(fake.releases, [true]);
});


test('an unlock failure does not hide the primary migration error', async () => {
  const original = new Error('statement failed');
  let unlockAttempted = false;
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('UP 0001_first')) {
        throw original;
      }
      if (sql.includes('pg_advisory_unlock')) {
        unlockAttempted = true;
        throw new Error('unlock query failed');
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationsWithPool({
        pool: fake.pool,
        snapshot: snapshotOf(['0001_first']),
        direction: 'up',
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationCleanupError);
      assert.ok(error.cause instanceof MigrationExecutionError);
      assert.equal((error.cause as MigrationExecutionError).cause, original);
      assert.equal(error.cleanupErrors.length, 1);
      assert.match(formatMigrationError(error), /statement failed/);
      assert.match(formatMigrationError(error), /unlock query failed/);
      return true;
    },
  );

  assert.equal(unlockAttempted, true);
  assert.deepEqual(fake.releases, [true]);
});

test('the pool is always closed and an end failure does not hide the primary error', async () => {
  const original = new Error('migration SQL failed');
  const endError = new Error('pool shutdown failed');
  const fake = fakePool({
    endError,
    onQuery: (sql) => {
      if (sql.includes('UP 0001_first')) {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationCleanupError);
      assert.ok(error.cause instanceof MigrationExecutionError);
      assert.equal((error.cause as MigrationExecutionError).cause, original);
      assert.deepEqual(error.cleanupErrors, [endError]);
      return true;
    },
  );
  assert.equal(fake.endCalls(), 1);
});

test('a successful command closes the pool and returns executed migrations', async () => {
  const fake = fakePool();
  const executed = await runMigrationCommand({
    direction: 'up',
    snapshot: snapshotOf(['0001_first']),
    createPool: () => fake.pool,
  });

  assert.deepEqual(executed, ['0001_first']);
  assert.equal(fake.endCalls(), 1);
  assert.equal(fake.connectCalls(), 1);
  assert.deepEqual(fake.releases, [undefined]);
});

test('a pg_try_advisory_lock query error releases with destruction and preserves the cause', async () => {
  const original = new Error('lock query connection failure');
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('pg_try_advisory_lock')) {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationLockError);
      assert.equal(error.cause, original);
      return true;
    },
  );

  assert.equal(fake.calls.length, 1);
  assert.match(fake.calls[0]?.sql ?? '', /pg_try_advisory_lock/);
  assert.deepEqual(fake.releaseAttempts, [true]);
  assert.deepEqual(fake.releases, [true]);
  assert.equal(fake.endCalls(), 1);
});

test('pg_advisory_unlock returning false is an error and requests client destruction', async () => {
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('pg_advisory_unlock')) {
        return { rows: [{ released: false }] };
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationLockError);
      assert.match((error as Error).message, /did not confirm release/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.some((text) => text.includes('pg_advisory_unlock')));
  assert.equal(sql.includes('ROLLBACK'), false);
  assert.deepEqual(fake.releaseAttempts, [true]);
  assert.deepEqual(fake.releases, [true]);
  assert.equal(fake.endCalls(), 1);
});

test('a BEGIN error preserves the cause, skips ROLLBACK and requests client destruction', async () => {
  const original = new Error('BEGIN failed');
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql === 'BEGIN') {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationExecutionError);
      assert.equal(error.cause, original);
      assert.equal(error.rollbackSucceeded, false);
      assert.match(error.message, /could not begin a transaction/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.includes('BEGIN'));
  assert.equal(sql.some((text) => text.includes('UP 0001_first')), false);
  assert.equal(sql.includes('ROLLBACK'), false);
  assert.equal(sql.includes('COMMIT'), false);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), false);
  assert.deepEqual(fake.releaseAttempts, [true]);
  assert.equal(fake.endCalls(), 1);
});

test('duplicate history rows are rejected without DDL, then unlocked and released normally', async () => {
  const fake = fakePool({ applied: ['0001_first', '0001_first'] });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationHistoryError);
      assert.match((error as Error).message, /Duplicate applied migration row/);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.equal(sql.some((text) => text.includes('CREATE ')), false);
  assert.equal(sql.includes('BEGIN'), false);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), true);
  assert.deepEqual(fake.releaseAttempts, [undefined]);
  assert.deepEqual(fake.releases, [undefined]);
  assert.equal(fake.endCalls(), 1);
});

test('a history SELECT error preserves the original error and requests client destruction', async () => {
  const original = new Error('history read failed');
  const fake = fakePool({
    applied: ['0001_first'],
    onQuery: (sql) => {
      if (sql.includes('SELECT name FROM')) {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => error === original,
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.equal(sql.length, 3);
  assert.match(sql[0] ?? '', /pg_try_advisory_lock/);
  assert.match(sql[1] ?? '', /to_regclass/);
  assert.match(sql[2] ?? '', /SELECT name FROM/);
  assert.equal(sql.some((text) => text.includes('CREATE ')), false);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), false);
  assert.deepEqual(fake.releaseAttempts, [true]);
  assert.equal(fake.endCalls(), 1);
});

test('a tracking-table creation error preserves the original error and requests destruction', async () => {
  const original = new Error('CREATE TABLE permission denied');
  const fake = fakePool({
    onQuery: (sql) => {
      if (sql.includes('CREATE TABLE IF NOT EXISTS')) {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => error === original,
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.some((text) => text.includes('CREATE SCHEMA IF NOT EXISTS')));
  assert.ok(sql.some((text) => text.includes('CREATE TABLE IF NOT EXISTS')));
  assert.equal(sql.includes('BEGIN'), false);
  assert.equal(sql.some((text) => text.includes('UP 0001_first')), false);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), false);
  assert.deepEqual(fake.releaseAttempts, [true]);
  assert.equal(fake.endCalls(), 1);
});

test('a pool.connect error preserves the original error and still closes the pool', async () => {
  const original = new Error('connect failed');
  const fake = fakePool({ connectError: original });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => error === original,
  );

  assert.equal(fake.connectCalls(), 1);
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.releaseAttempts.length, 0);
  assert.equal(fake.endCalls(), 1);
});

test('a createPool factory error is propagated without attempting cleanup of a missing pool', async () => {
  const original = new Error('pool configuration rejected');
  let factoryCalls = 0;

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => {
          factoryCalls += 1;
          throw original;
        },
      }),
    (error: unknown) => error === original,
  );

  assert.equal(factoryCalls, 1);
});

test('a release error is recorded once without retry and does not hide the primary error', async () => {
  const original = new Error('migration SQL failed');
  const releaseFailure = new Error('release failed');
  const fake = fakePool({
    releaseError: releaseFailure,
    onQuery: (sql) => {
      if (sql.includes('UP 0001_first')) {
        throw original;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationCleanupError);
      assert.ok(error.cause instanceof MigrationExecutionError);
      assert.equal((error.cause as MigrationExecutionError).cause, original);
      assert.deepEqual(error.cleanupErrors, [releaseFailure]);
      return true;
    },
  );

  assert.equal(fake.releaseAttempts.length, 1);
  assert.deepEqual(fake.releaseAttempts, [undefined]);
  assert.equal(fake.releases.length, 0);
  assert.equal(fake.endCalls(), 1);
  assert.ok(
    fake.calls.some((call) => call.sql.includes('pg_advisory_unlock')),
  );
  assert.equal(fake.calls.some((call) => call.sql.includes('ROLLBACK')), true);
});

test('a release(true) error after an uncertain COMMIT is recorded once without retry', async () => {
  const commitFailure = new Error('connection lost while awaiting COMMIT');
  const releaseFailure = new Error('release(true) failed');
  const fake = fakePool({
    releaseError: releaseFailure,
    onQuery: (sql) => {
      if (sql === 'COMMIT') {
        throw commitFailure;
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.ok(error instanceof MigrationCleanupError);
      assert.ok(error.cause instanceof MigrationCommitUncertainError);
      assert.equal((error.cause as MigrationCommitUncertainError).cause, commitFailure);
      assert.deepEqual(error.cleanupErrors, [releaseFailure]);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.equal(sql.filter((text) => text === 'COMMIT').length, 1);
  assert.equal(sql.includes('ROLLBACK'), false);
  assert.equal(sql.some((text) => text.includes('pg_advisory_unlock')), false);
  assert.equal(fake.releaseAttempts.length, 1);
  assert.deepEqual(fake.releaseAttempts, [true]);
  assert.equal(fake.releases.length, 0);
  assert.equal(fake.endCalls(), 1);
});

test('a pool.end error after a successful migration is propagated directly', async () => {
  const endFailure = new Error('pool shutdown failed');
  let unlockCount = 0;
  const fake = fakePool({
    endError: endFailure,
    onQuery: (sql) => {
      if (sql.includes('pg_advisory_unlock')) {
        unlockCount += 1;
        return { rows: [{ released: true }] };
      }
      return undefined;
    },
  });

  await assert.rejects(
    () =>
      runMigrationCommand({
        direction: 'up',
        snapshot: snapshotOf(['0001_first']),
        createPool: () => fake.pool,
      }),
    (error: unknown) => {
      assert.equal(error, endFailure);
      assert.equal(error instanceof MigrationCleanupError, false);
      return true;
    },
  );

  const sql = fake.calls.map((call) => call.sql);
  assert.ok(sql.includes('BEGIN'));
  assert.ok(sql.includes('UP 0001_first'));
  assert.ok(sql.some((text) => text.includes('INSERT INTO')));
  const commitIndex = sql.findIndex((text) => text === 'COMMIT');
  const unlockIndex = sql.findIndex((text) => text.includes('pg_advisory_unlock'));
  assert.notEqual(commitIndex, -1);
  assert.notEqual(unlockIndex, -1);
  assert.ok(commitIndex < unlockIndex);
  assert.equal(unlockCount, 1);
  assert.equal(fake.releaseAttempts.length, 1);
  assert.deepEqual(fake.releaseAttempts, [undefined]);
  assert.deepEqual(fake.releases, [undefined]);
  assert.equal(fake.endCalls(), 1);
});

test('the advisory lock key is the documented constant', () => {
  assert.equal(MIGRATION_ADVISORY_LOCK_KEY.toString(), MIGRATION_ADVISORY_LOCK_KEY_VALUE);
});

// Kept in the test as a literal so an accidental edit to the lock key is visible.
const MIGRATION_ADVISORY_LOCK_KEY_VALUE = '4920535889820799556';
