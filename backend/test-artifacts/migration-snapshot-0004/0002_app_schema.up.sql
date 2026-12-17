-- 0002_app_schema (up)
--
-- Creates the application schema owned by app_owner and grants the runtime
-- role (app_api) least-privilege access. NO business tables are created here.
--
-- Prerequisite: roles app_owner and app_api exist (see db/bootstrap).
-- Executed by app_owner (MIGRATIONS_DATABASE_URL).

CREATE SCHEMA IF NOT EXISTS app;

-- The schema is owned by the role that created it (app_owner).
-- Runtime role gets USAGE only — never CREATE.
GRANT USAGE ON SCHEMA app TO app_api;
REVOKE CREATE ON SCHEMA app FROM app_api;
REVOKE CREATE ON SCHEMA app FROM PUBLIC;

-- Objects created later by app_owner in this schema become usable by app_api
-- with DML rights only (no DDL).
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_api;
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_api;

-- The migration bookkeeping schema is a service schema: not accessible to the
-- runtime role. It is created by the migration runner before migrations run.
REVOKE ALL ON SCHEMA app_meta FROM app_api;
REVOKE ALL ON SCHEMA app_meta FROM PUBLIC;
