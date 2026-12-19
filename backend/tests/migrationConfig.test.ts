import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  loadMigrationConfig,
  MigrationConfigError,
} from '../src/db/migrationConfig';

test('migration config accepts only a dedicated app_owner PostgreSQL URL', () => {
  const config = loadMigrationConfig({
    MIGRATIONS_DATABASE_URL: 'postgres://app_owner:secret@db:5432/diarytrader',
  });
  assert.equal(config.connectionString, 'postgres://app_owner:secret@db:5432/diarytrader');
  assert.equal(config.poolMax, 1);
});

test('migration config rejects a missing URL without exposing secrets', () => {
  assert.throws(
    () => loadMigrationConfig({}),
    (error: unknown) => error instanceof MigrationConfigError &&
      /MIGRATIONS_DATABASE_URL is required/.test(error.message),
  );
});

test('migration config rejects runtime and administrator roles', () => {
  for (const username of ['app_api', 'postgres', 'app_maintenance']) {
    assert.throws(
      () => loadMigrationConfig({
        MIGRATIONS_DATABASE_URL: `postgres://${username}:secret@db:5432/diarytrader`,
      }),
      MigrationConfigError,
      username,
    );
  }
});

test('migration config rejects malformed, non-PostgreSQL and incomplete URLs', () => {
  for (const value of [
    'not-a-url',
    'https://app_owner:secret@db/diarytrader',
    'postgres://app_owner@db/diarytrader',
    'postgres://app_owner:secret@db',
  ]) {
    assert.throws(
      () => loadMigrationConfig({ MIGRATIONS_DATABASE_URL: value }),
      MigrationConfigError,
      value,
    );
  }
});
