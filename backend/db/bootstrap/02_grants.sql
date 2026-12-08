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

-- Require psql >= 15.
SELECT split_part(:'VERSION', '.', 1)::int AS psql_major \gset
\if :psql_major < 15
  \echo 'ERROR: psql >= 15 is required (this script uses \\getenv). Aborting.'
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

\echo 'Database-level grants applied.'
