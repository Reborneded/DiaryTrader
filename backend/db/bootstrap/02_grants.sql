-- 02_grants.sql — database-level privileges for the DiaryTrader roles.
--
-- Run as a PostgreSQL administrator AFTER 01_roles.sql.
--
-- Prerequisites:
--   * psql >= 15 (uses \getenv);
--   * environment variable APP_DB_NAME is set (target database name).
--
-- Idempotent: safe to run multiple times.
--
-- Schema-level privileges (USAGE on the application schema and default
-- privileges for future tables/sequences) are granted by the migration that
-- creates the schema, which runs as app_owner — see migrations/0002_app_schema.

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

-- Read the target database name from the environment.
\getenv app_db_name APP_DB_NAME

SELECT (:'app_db_name' <> '') AS db_name_ok \gset
\if :db_name_ok
\else
  \echo 'ERROR: APP_DB_NAME is empty or not set. Aborting.'
  \quit 1
\endif

-- Both roles may connect to the database.
GRANT CONNECT ON DATABASE :"app_db_name" TO app_owner, app_api;

-- Only the owner role may create schemas (needed to create the app schema).
GRANT CREATE ON DATABASE :"app_db_name" TO app_owner;

-- The runtime role must NOT be able to create schemas or objects.
REVOKE CREATE ON DATABASE :"app_db_name" FROM app_api;

-- ---------------------------------------------------------------------------
-- public schema hardening
-- ---------------------------------------------------------------------------

-- Step 1: revoke CREATE on `public` from the runtime role directly.
REVOKE CREATE ON SCHEMA public FROM app_api;

-- Step 2: app_api may still hold CREATE on `public` through PUBLIC. Re-check
-- the EFFECTIVE privilege (has_schema_privilege accounts for PUBLIC) and, only
-- if it is still present, revoke CREATE on `public` from PUBLIC. USAGE on
-- `public` is deliberately NOT revoked.
DO $$
BEGIN
  IF has_schema_privilege('app_api', 'public', 'CREATE') THEN
    RAISE WARNING
      'app_api still has CREATE on public via PUBLIC; revoking CREATE on public from PUBLIC. GLOBAL IMPACT: this affects every role in the database that does not hold CREATE on public explicitly (in PostgreSQL 15+ this is already the default, so the revoke is effectively a no-op).';
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  ELSE
    RAISE NOTICE 'app_api has no CREATE on public (already restricted).';
  END IF;
END
$$;

-- Step 3: re-verify that app_api has no CREATE on `public`.
DO $$
BEGIN
  IF has_schema_privilege('app_api', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'app_api still has CREATE on the public schema.';
  END IF;
  RAISE NOTICE 'Verified: app_api has no CREATE on public.';
END
$$;

-- Step 4: verify that app_api is not a member of the owner role.
DO $$
BEGIN
  IF pg_has_role('app_api', 'app_owner', 'MEMBER') THEN
    RAISE EXCEPTION 'app_api must not be a member of app_owner.';
  END IF;
END
$$;

\echo 'Database-level grants applied and verified.'
