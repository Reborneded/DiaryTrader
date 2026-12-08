-- 01_roles.sql — create/refresh the DiaryTrader PostgreSQL roles.
--
-- Run as a PostgreSQL administrator against the target database.
--
-- Prerequisites:
--   * psql >= 15 (uses \getenv to read secrets from the environment);
--   * environment variables APP_OWNER_PASSWORD and APP_API_PASSWORD are set
--     and non-empty. Secrets are NEVER stored in this file, passed as CLI
--     arguments, or echoed to output.
--
-- Idempotent: safe to run multiple times, including on an existing database.
-- It NEVER touches the administrator account or its password.
--
-- Roles:
--   app_owner — owns the application schema and tables; used ONLY for migrations.
--   app_api   — backend runtime role; owns nothing and has no admin privileges.

-- Do not echo statements (keeps secrets out of psql output).
\set ECHO none

-- Require psql >= 15 (needed for \getenv). The comparison is evaluated in SQL
-- because psql's \if expects a boolean, not an arithmetic expression.
SELECT (split_part(:'VERSION', '.', 1)::int >= 15) AS psql_ok \gset
\if :psql_ok
\else
  \echo 'ERROR: psql >= 15 is required (this script uses \\getenv). Aborting.'
  \quit 1
\endif

-- Read secrets from the environment (never from files or CLI arguments).
\getenv app_owner_password APP_OWNER_PASSWORD
\getenv app_api_password APP_API_PASSWORD

-- Abort if either secret is empty or missing.
SELECT (:'app_owner_password' <> '') AS owner_pw_ok,
       (:'app_api_password'   <> '') AS api_pw_ok
\gset

\if :owner_pw_ok
\else
  \echo 'ERROR: APP_OWNER_PASSWORD is empty or not set. Aborting.'
  \quit 1
\endif

\if :api_pw_ok
\else
  \echo 'ERROR: APP_API_PASSWORD is empty or not set. Aborting.'
  \quit 1
\endif

-- Create the roles if they do not exist yet (attributes enforced below).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_owner') THEN
    CREATE ROLE app_owner LOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_api') THEN
    CREATE ROLE app_api LOGIN;
  END IF;
END
$$;

-- Enforce the exact attribute set on both roles and set their passwords.
-- NOSUPERUSER / NOBYPASSRLS / NOCREATEDB / NOCREATEROLE are mandatory.
ALTER ROLE app_owner
  WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
  PASSWORD :'app_owner_password';

ALTER ROLE app_api
  WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
  PASSWORD :'app_api_password';

-- The runtime role must NEVER be a member of the owner or any administrative
-- role. (No-op if the membership does not exist; idempotent.)
REVOKE app_owner FROM app_api;

-- Verify: app_api is a member of neither app_owner nor any superuser role.
DO $$
BEGIN
  IF pg_has_role('app_api', 'app_owner', 'MEMBER') THEN
    RAISE EXCEPTION 'app_api must not be a member of app_owner.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members m
    JOIN pg_roles granted ON granted.oid = m.roleid
    JOIN pg_roles member  ON member.oid  = m.member
    WHERE member.rolname = 'app_api' AND granted.rolsuper
  ) THEN
    RAISE EXCEPTION 'app_api must not be a member of a superuser role.';
  END IF;
END
$$;

\echo 'Roles app_owner and app_api are configured and membership verified.'
