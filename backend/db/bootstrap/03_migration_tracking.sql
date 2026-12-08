-- 03_migration_tracking.sql — ensure migration bookkeeping lives in app_meta.
--
-- Run as a PostgreSQL administrator AFTER 01_roles.sql and 02_grants.sql.
--
-- Goals:
--   * app_meta.schema_migrations is owned by app_owner (migration role);
--   * a legacy public.schema_migrations (created by earlier S0 runs) is moved
--     into app_meta WITHOUT losing history; the table is NEVER dropped;
--   * when both tables exist, their structures are checked before merging;
--   * the runtime role (app_api) receives no privileges on app_meta.
--
-- Idempotent and non-destructive. Does not touch the administrator account.

\set ECHO none

-- Require psql >= 15 (needed for \getenv). The comparison is evaluated in SQL
-- because psql's \if expects a boolean, not an arithmetic expression.
SELECT (split_part(:'VERSION', '.', 1)::int >= 15) AS psql_ok \gset
\if :psql_ok
\else
  \echo 'ERROR: psql >= 15 is required. Aborting.'
  \quit 1
\endif

-- Service schema owned by the migration role.
CREATE SCHEMA IF NOT EXISTS app_meta AUTHORIZATION app_owner;
ALTER SCHEMA app_meta OWNER TO app_owner;

-- Keep the runtime role and PUBLIC out of the service schema.
REVOKE ALL ON SCHEMA app_meta FROM app_api;
REVOKE ALL ON SCHEMA app_meta FROM PUBLIC;

-- Move/merge a legacy tracking table, preserving history.
DO $$
DECLARE
  has_public boolean;
  has_meta boolean;
  compatible boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'schema_migrations'
  ) INTO has_public;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'app_meta' AND table_name = 'schema_migrations'
  ) INTO has_meta;

  IF has_public AND NOT has_meta THEN
    -- Move the existing table (data, primary key and indexes move with it).
    ALTER TABLE public.schema_migrations SET SCHEMA app_meta;
    RAISE NOTICE 'Moved public.schema_migrations to app_meta (history preserved).';

  ELSIF has_public AND has_meta THEN
    -- Both exist: verify structural compatibility before merging.
    SELECT
      EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'app_meta' AND table_name = 'schema_migrations'
                AND column_name = 'name')
      AND EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'app_meta' AND table_name = 'schema_migrations'
                AND column_name = 'applied_at')
      AND EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'schema_migrations'
                AND column_name = 'name')
      AND EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'schema_migrations'
                AND column_name = 'applied_at')
    INTO compatible;

    IF compatible THEN
      INSERT INTO app_meta.schema_migrations (name, applied_at)
      SELECT name, applied_at FROM public.schema_migrations
      ON CONFLICT (name) DO NOTHING;
      RAISE NOTICE 'Merged records from public.schema_migrations into app_meta; legacy table left intact.';
    ELSE
      RAISE WARNING
        'Structure mismatch between public.schema_migrations and app_meta.schema_migrations; merge skipped (history left intact).';
    END IF;

  ELSE
    RAISE NOTICE 'No legacy schema_migrations table found; nothing to move.';
  END IF;

  -- Guarantee ownership of the target table whenever it exists, regardless of
  -- which branch was taken above.
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'app_meta' AND table_name = 'schema_migrations'
  ) THEN
    ALTER TABLE app_meta.schema_migrations OWNER TO app_owner;
    RAISE NOTICE 'app_meta.schema_migrations is owned by app_owner.';
  END IF;
END
$$;

\echo 'Migration tracking table is in app_meta and owned by app_owner.'
