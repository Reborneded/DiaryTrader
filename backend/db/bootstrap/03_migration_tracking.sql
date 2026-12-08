-- 03_migration_tracking.sql — relocate migration bookkeeping into app_meta.
--
-- Run as a PostgreSQL administrator AFTER 01_roles.sql and 02_grants.sql.
--
-- Prerequisites:
--   * psql >= 15 (uses the built-in numeric variable VERSION_NUM);
--   * roles app_owner and app_api already exist (created by 01_roles.sql).
--
-- Goal (S1):
--   * migration bookkeeping lives in the dedicated service schema `app_meta`,
--     owned by app_owner, and is NOT accessible to app_api or PUBLIC;
--   * a legacy `public.schema_migrations` is preserved without loss:
--       - if only the legacy table exists, it is MOVED into app_meta;
--       - if both tables exist, their histories are MERGED into app_meta after
--         strict structure and unique-key checks, WITHOUT dropping or altering
--         the legacy table;
--       - if neither exists, nothing is created here (the migration runner
--         creates app_meta.schema_migrations as app_owner on first use).
--
-- This script NEVER drops a table and NEVER modifies or deletes existing rows.
-- Idempotent: safe to run multiple times.

\set ECHO none

-- Require psql >= 15. This checks the CLIENT (psql) version, not the
-- PostgreSQL server version: psql's built-in numeric variable VERSION_NUM
-- (e.g. 160003 for psql 16.3) reflects the psql binary itself.
-- \if expects a boolean, so the comparison result is captured into psql_ok.
SELECT (:'VERSION_NUM'::int >= 150000) AS psql_ok \gset
\if :psql_ok
\else
    \echo 'ERROR: psql 15 or newer is required'
    \quit 1
\endif

-- ---------------------------------------------------------------------------
-- 1. Ensure the service schema exists and is owned by app_owner.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'app_meta') THEN
    CREATE SCHEMA app_meta AUTHORIZATION app_owner;
    RAISE NOTICE 'Created schema app_meta owned by app_owner.';
  END IF;
END
$$;

-- Enforce ownership even if the schema already existed (idempotent).
ALTER SCHEMA app_meta OWNER TO app_owner;

-- ---------------------------------------------------------------------------
-- 2. Relocate / merge the tracking table (never drop, never lose rows).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  legacy_exists boolean := to_regclass('public.schema_migrations') IS NOT NULL;
  target_exists boolean := to_regclass('app_meta.schema_migrations') IS NOT NULL;
  both_exist boolean;
  legacy_count integer;
  target_count integer;
  matching_count integer;
  has_unique_name boolean;
  conflicts integer;
  moved integer;
BEGIN
  both_exist := legacy_exists AND target_exists;

  -- Neither table yet: the migration runner will create it as app_owner.
  IF NOT legacy_exists AND NOT target_exists THEN
    RAISE NOTICE 'No migration tracking table found; app_meta.schema_migrations will be created by the first migration as app_owner.';
    RETURN;
  END IF;

  -- Only the legacy table exists: move it into app_meta (history preserved).
  IF legacy_exists AND NOT target_exists THEN
    ALTER TABLE public.schema_migrations SET SCHEMA app_meta;
    target_exists := true;
    RAISE NOTICE 'Moved public.schema_migrations to app_meta.schema_migrations.';
  END IF;

  -- Both tables exist: compare structure column by column
  -- (name + type + typmod + collation) before touching any data.
  IF both_exist THEN
    SELECT count(*) INTO legacy_count
      FROM pg_attribute a
     WHERE a.attrelid = 'public.schema_migrations'::regclass
       AND a.attnum > 0 AND NOT a.attisdropped;

    SELECT count(*) INTO target_count
      FROM pg_attribute a
     WHERE a.attrelid = 'app_meta.schema_migrations'::regclass
       AND a.attnum > 0 AND NOT a.attisdropped;

    SELECT count(*) INTO matching_count
      FROM pg_attribute l
      JOIN pg_attribute t
        ON t.attrelid = 'app_meta.schema_migrations'::regclass
       AND t.attname = l.attname
       AND t.attnum > 0 AND NOT t.attisdropped
     WHERE l.attrelid = 'public.schema_migrations'::regclass
       AND l.attnum > 0 AND NOT l.attisdropped
       AND l.atttypid = t.atttypid
       AND l.atttypmod = t.atttypmod
       AND l.attcollation = t.attcollation;

    IF legacy_count <> 2 OR target_count <> 2 OR matching_count <> 2 THEN
      RAISE EXCEPTION
        'Structure mismatch between public.schema_migrations and app_meta.schema_migrations (legacy columns=%, target columns=%, matching=%). Refusing to merge.',
        legacy_count, target_count, matching_count;
    END IF;
  END IF;

  -- The canonical table must have a single-column, non-partial unique/primary
  -- key on `name` (applies whenever the target table exists).
  IF target_exists THEN
    SELECT EXISTS (
      SELECT 1
        FROM pg_index i
        JOIN pg_attribute a
          ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
       WHERE i.indrelid = 'app_meta.schema_migrations'::regclass
         AND i.indisunique
         AND i.indisvalid
         AND i.indisready
         AND i.indimmediate
         AND i.indpred IS NULL
         AND i.indnkeyatts = 1
         AND a.attname = 'name'
    ) INTO has_unique_name;

    IF NOT has_unique_name THEN
      RAISE EXCEPTION
        'app_meta.schema_migrations has no single-column unique/primary key on "name"; refusing to proceed.';
    END IF;
  END IF;

  -- Both tables exist: detect conflicts, then merge history into app_meta.
  IF both_exist THEN
    -- Same name but different applied_at (NULL-safe comparison).
    SELECT count(*) INTO conflicts
      FROM public.schema_migrations l
      JOIN app_meta.schema_migrations t ON t.name = l.name
     WHERE l.applied_at IS DISTINCT FROM t.applied_at;

    IF conflicts > 0 THEN
      RAISE EXCEPTION
        'Conflicting migration history between public and app_meta (% row(s) differ). Refusing to merge.',
        conflicts;
    END IF;

    -- Copy only the rows that are missing from app_meta. Existing rows are
    -- left untouched and the legacy table is preserved as-is.
    INSERT INTO app_meta.schema_migrations (name, applied_at)
    SELECT l.name, l.applied_at
      FROM public.schema_migrations l
     WHERE NOT EXISTS (
       SELECT 1 FROM app_meta.schema_migrations t WHERE t.name = l.name
     );

    GET DIAGNOSTICS moved = ROW_COUNT;
    RAISE NOTICE
      'Merged % missing row(s) into app_meta.schema_migrations; legacy public.schema_migrations left intact.',
      moved;
  END IF;

  -- Enforce the final owner of the canonical tracking table.
  IF target_exists THEN
    ALTER TABLE app_meta.schema_migrations OWNER TO app_owner;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 3. Deny access to app_api and PUBLIC.
-- ---------------------------------------------------------------------------
REVOKE ALL ON SCHEMA app_meta FROM app_api;
REVOKE ALL ON SCHEMA app_meta FROM PUBLIC;

DO $$
BEGIN
  IF to_regclass('app_meta.schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE app_meta.schema_migrations FROM app_api;
    REVOKE ALL ON TABLE app_meta.schema_migrations FROM PUBLIC;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 4. Verify the final state (fail-closed).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  schema_owner text;
  table_owner text;
BEGIN
  SELECT pg_get_userbyid(nspowner) INTO schema_owner
    FROM pg_namespace WHERE nspname = 'app_meta';
  IF schema_owner IS DISTINCT FROM 'app_owner' THEN
    RAISE EXCEPTION 'Schema app_meta must be owned by app_owner (found %).', schema_owner;
  END IF;

  IF to_regclass('app_meta.schema_migrations') IS NULL THEN
    RAISE NOTICE 'app_meta.schema_migrations does not exist yet; nothing more to verify.';
    RETURN;
  END IF;

  SELECT pg_get_userbyid(relowner) INTO table_owner
    FROM pg_class WHERE oid = 'app_meta.schema_migrations'::regclass;
  IF table_owner IS DISTINCT FROM 'app_owner' THEN
    RAISE EXCEPTION 'app_meta.schema_migrations must be owned by app_owner (found %).', table_owner;
  END IF;

  IF has_table_privilege('app_api', 'app_meta.schema_migrations', 'SELECT')
     OR has_table_privilege('app_api', 'app_meta.schema_migrations', 'INSERT')
     OR has_table_privilege('app_api', 'app_meta.schema_migrations', 'UPDATE')
     OR has_table_privilege('app_api', 'app_meta.schema_migrations', 'DELETE') THEN
    RAISE EXCEPTION 'app_api must have no privileges on app_meta.schema_migrations.';
  END IF;

  RAISE NOTICE 'Verified: app_meta.schema_migrations owned by app_owner; app_api has no access.';
END
$$;

\echo 'Migration tracking relocated to app_meta.schema_migrations (owner app_owner).'
