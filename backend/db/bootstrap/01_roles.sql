-- 01_roles.sql — create/refresh the DiaryTrader PostgreSQL roles.
--
-- Run as a PostgreSQL administrator against the target database.
--
-- Prerequisites:
--   * psql >= 15 (uses \getenv to read secrets from the environment);
--   * environment variables APP_OWNER_PASSWORD, APP_API_PASSWORD and APP_MAINTENANCE_PASSWORD are set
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

-- Read secrets from the environment (never from files or CLI arguments).
\getenv app_owner_password APP_OWNER_PASSWORD
\getenv app_api_password APP_API_PASSWORD
\getenv app_maintenance_password APP_MAINTENANCE_PASSWORD

-- Abort if either secret is empty or missing.
SELECT (:'app_owner_password' <> '') AS owner_pw_ok,
       (:'app_api_password'   <> '') AS api_pw_ok,
       (:'app_maintenance_password' <> '') AS maintenance_pw_ok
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

\if :maintenance_pw_ok
\else
  \echo 'ERROR: APP_MAINTENANCE_PASSWORD is empty or not set. Aborting.'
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
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_maintenance') THEN
    CREATE ROLE app_maintenance LOGIN;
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

ALTER ROLE app_maintenance
  WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE
  PASSWORD :'app_maintenance_password';

-- The runtime role must NEVER be a member of the owner role. Revoke the
-- membership explicitly, but only when it currently exists. Idempotent.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members m
      JOIN pg_roles granted ON granted.oid = m.roleid
      JOIN pg_roles member  ON member.oid  = m.member
     WHERE member.rolname = 'app_api' AND granted.rolname = 'app_owner'
  ) THEN
    REVOKE app_owner FROM app_api;
    RAISE NOTICE 'Revoked app_owner membership from app_api.';
  END IF;
END
$$;

-- app_api and app_owner must never inherit the maintenance capability.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid JOIN pg_roles member ON member.oid=m.member WHERE granted.rolname='app_maintenance' AND member.rolname IN ('app_api','app_owner')) THEN
    EXECUTE 'REVOKE app_maintenance FROM app_api, app_owner';
  END IF;
END
$$;

-- Verify the effective state of both roles (fail-closed):
--   * app_api is a member of neither app_owner nor ANY privileged/admin role
--     (superuser, CREATEROLE, CREATEDB or BYPASSRLS);
--   * app_api and app_owner actually carry only the restricted attributes.
DO $$
DECLARE
  privileged_role text;
BEGIN
  -- 1. app_api must not belong to app_owner (directly or transitively).
  IF pg_has_role('app_api', 'app_owner', 'MEMBER') THEN
    RAISE EXCEPTION 'app_api must not be a member of app_owner.';
  END IF;

  -- 2. app_api must not belong to any privileged/admin role, INCLUDING
  --    transitive membership (e.g. app_api -> role_x -> superuser). We build
  --    the transitive closure of the roles app_api is a member of and check it.
  SELECT granted.rolname
    INTO privileged_role
    FROM (
      WITH RECURSIVE memberships(roleid) AS (
        SELECT m.roleid
          FROM pg_auth_members m
          JOIN pg_roles r ON r.oid = m.member
         WHERE r.rolname = 'app_api'
        UNION
        SELECT m.roleid
          FROM pg_auth_members m
          JOIN memberships ms ON ms.roleid = m.member
      )
      SELECT ms.roleid FROM memberships ms
    ) reachable
    JOIN pg_roles granted ON granted.oid = reachable.roleid
   WHERE granted.rolsuper OR granted.rolcreaterole OR granted.rolcreatedb OR granted.rolbypassrls
   LIMIT 1;

  IF privileged_role IS NOT NULL THEN
    RAISE EXCEPTION 'app_api must not be a member of privileged role % (direct or transitive).', privileged_role;
  END IF;

  -- 3. Effective attributes of app_api must be the restricted set.
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'app_api'
       AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)
  ) THEN
    RAISE EXCEPTION 'app_api has administrative attributes.';
  END IF;

  -- 4. app_maintenance must not inherit any role membership.
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid JOIN pg_roles member ON member.oid=m.member WHERE member.rolname='app_maintenance' OR granted.rolname='app_maintenance') THEN
    RAISE EXCEPTION 'app_maintenance membership must be isolated from all application roles.';
  END IF;

  -- 5. All application roles carry only restricted attributes.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('app_owner','app_api','app_maintenance')
       AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)) THEN
    RAISE EXCEPTION 'An application role has administrative attributes.';
  END IF;
END
$$;

\echo 'Roles app_owner and app_api are configured and membership verified.'
