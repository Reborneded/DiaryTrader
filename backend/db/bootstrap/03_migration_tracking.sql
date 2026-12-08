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
    -- Both exist: verify structural compatibility before merging. The tables
    -- are compatible only when each has both `name` and `applied_at` columns
    -- AND the corresponding data types match.
    SELECT (count(*) = 4 AND count(DISTINCT column_name || ':' || data_type) = 2)
      INTO compatible
      FROM information_schema.columns
     WHERE table_name = 'schema_migrations'
       AND table_schema IN ('public', 'app_meta')
       AND column_name IN ('name', 'applied_at');

    IF NOT compatible THEN
      RAISE EXCEPTION
        'Structure mismatch between public.schema_migrations and app_meta.schema_migrations; cannot safely merge migration history. Bootstrap stopped; no table was modified.';
    ELSE
      -- Detect a real conflict: the same migration `name` recorded with a
      -- DIFFERENT `applied_at`. This is NOT silently ignored — bootstrap stops.
      IF EXISTS (
        SELECT 1
          FROM app_meta.schema_migrations m
          JOIN public.schema_migrations  p ON p.name = m.name
         WHERE p.applied_at <> m.applied_at
      ) THEN
        RAISE EXCEPTION
          'Conflicting schema_migrations records: the same migration name is recorded with different applied_at in public and app_meta. Resolve the discrepancy manually; both tables are left intact.';
      END IF;

      -- Copy records missing from app_meta (identical duplicates are ignored).
      INSERT INTO app_meta.schema_migrations (name, applied_at)
      SELECT p.name, p.applied_at
        FROM public.schema_migrations p
       WHERE NOT EXISTS (
         SELECT 1 FROM app_meta.schema_migrations m WHERE m.name = p.name
       );
      RAISE NOTICE 'Merged records from public.schema_migrations into app_meta; legacy table left intact.';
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
