/**
 * Discovery and validation of SQL migration files.
 *
 * A migration is a canonical pair:
 *   <NNNN>_<name>.up.sql
 *   <NNNN>_<name>.down.sql
 *
 * The snapshot returned here is read once and used for the whole migration
 * run, so a later filesystem change cannot alter already validated input.
 */

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export const MIGRATION_NAME_PATTERN = /^(\d{4})_([a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/;

const UP_SUFFIX = '.up.sql';
const DOWN_SUFFIX = '.down.sql';

export type MigrationDirection = 'up' | 'down';

export interface Migration {
  readonly name: string;
  readonly number: number;
  readonly upFile: string;
  readonly downFile: string;
  readonly upSql: string;
  readonly downSql: string;
}

export interface MigrationSnapshot {
  readonly entries: readonly Migration[];
  get(name: string): Migration | undefined;
}

export class MigrationFileError extends Error {
  public override readonly name = 'MigrationFileError';
}

interface PendingPair {
  readonly name: string;
  readonly number: number;
  upFile?: string;
  downFile?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function invalidName(file: string): string {
  return (
    `Invalid migration file name "${file}". Expected ` +
    '<NNNN>_<lowercase_name>.up.sql or <NNNN>_<lowercase_name>.down.sql.'
  );
}

/**
 * Reads, validates and freezes all migration pairs in `directory`.
 *
 * Validation errors are collected where practical and reported together. Any
 * SQL-looking entry that is not a valid pair member is rejected rather than
 * silently ignored.
 */
export async function loadMigrationSnapshot(directory: string): Promise<MigrationSnapshot> {
  let directoryEntries;
  try {
    directoryEntries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new MigrationFileError(
      `Cannot read migrations directory "${directory}": ${errorMessage(error)}`,
      { cause: error },
    );
  }

  const errors: string[] = [];
  const pairs = new Map<string, PendingPair>();

  for (const entry of directoryEntries) {
    const file = entry.name;
    const looksLikeSql = file.toLowerCase().endsWith('.sql');
    if (!looksLikeSql) {
      continue;
    }
    if (!entry.isFile()) {
      errors.push(`Migration entry "${file}" is not a regular file.`);
      continue;
    }

    let base: string;
    let direction: MigrationDirection;
    if (file.endsWith(UP_SUFFIX)) {
      base = file.slice(0, -UP_SUFFIX.length);
      direction = 'up';
    } else if (file.endsWith(DOWN_SUFFIX)) {
      base = file.slice(0, -DOWN_SUFFIX.length);
      direction = 'down';
    } else {
      errors.push(
        `Unknown SQL file "${file}" in migrations directory. ` +
          'Only paired <NNNN>_<name>.up.sql and .down.sql files are allowed.',
      );
      continue;
    }

    const match = MIGRATION_NAME_PATTERN.exec(base);
    if (match === null) {
      errors.push(invalidName(file));
      continue;
    }

    const numberText = match[1] as string;
    const number = Number(numberText);
    if (number < 1) {
      errors.push(`Migration number must be at least 0001: "${file}".`);
      continue;
    }

    const existing = pairs.get(base);
    const pair: PendingPair =
      existing ?? {
        name: base,
        number,
      };
    if (direction === 'up') {
      pair.upFile = file;
    } else {
      pair.downFile = file;
    }
    pairs.set(base, pair);
  }

  const numbers = new Map<number, string[]>();
  for (const pair of pairs.values()) {
    const names = numbers.get(pair.number) ?? [];
    names.push(pair.name);
    numbers.set(pair.number, names);
  }
  for (const [number, names] of numbers) {
    if (names.length > 1) {
      const label = String(number).padStart(4, '0');
      errors.push(
        `Duplicate migration number ${label}: ${names.sort().join(', ')}.`,
      );
    }
  }

  const sorted = [...pairs.values()].sort(
    (left, right) => left.number - right.number || left.name.localeCompare(right.name),
  );
  for (const pair of sorted) {
    if (pair.upFile === undefined) {
      errors.push(
        `Migration "${pair.name}" has no .up.sql file (expected "${pair.name}.up.sql").`,
      );
    }
    if (pair.downFile === undefined) {
      errors.push(
        `Migration "${pair.name}" has no .down.sql file (expected "${pair.name}.down.sql").`,
      );
    }
  }

  for (let index = 0; index < sorted.length; index += 1) {
    const expected = index + 1;
    const pair = sorted[index] as PendingPair;
    if (pair.number !== expected) {
      const expectedLabel = String(expected).padStart(4, '0');
      const actualLabel = String(pair.number).padStart(4, '0');
      errors.push(
        `Migration numbering must be contiguous from 0001: expected ${expectedLabel}, ` +
          `found ${actualLabel} (${pair.name}).`,
      );
      break;
    }
  }

  if (errors.length > 0) {
    throw new MigrationFileError(
      `Invalid migrations in "${directory}":\n- ${errors.join('\n- ')}`,
    );
  }

  const migrations: Migration[] = [];
  for (const pair of sorted) {
    const upFile = pair.upFile as string;
    const downFile = pair.downFile as string;
    let upSql: string;
    let downSql: string;
    try {
      [upSql, downSql] = await Promise.all([
        readFile(path.join(directory, upFile), 'utf8'),
        readFile(path.join(directory, downFile), 'utf8'),
      ]);
    } catch (error) {
      throw new MigrationFileError(
        `Cannot read migration "${pair.name}": ${errorMessage(error)}`,
        { cause: error },
      );
    }

    migrations.push(
      Object.freeze({
        name: pair.name,
        number: pair.number,
        upFile,
        downFile,
        upSql,
        downSql,
      }),
    );
  }

  const frozenEntries = Object.freeze(migrations);
  const byName = new Map(frozenEntries.map((migration) => [migration.name, migration]));

  return Object.freeze({
    entries: frozenEntries,
    get(name: string): Migration | undefined {
      return byName.get(name);
    },
  });
}
