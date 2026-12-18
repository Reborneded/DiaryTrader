-- 0005_revoke_broad_app_api_defaults (up)
--
-- Remove blanket runtime DML/sequence grants created by 0002.
-- Future objects must receive explicit, object-specific grants in their own
-- migrations after their access requirements and RLS policies are defined.
-- Existing objects are not modified by ALTER DEFAULT PRIVILEGES.
--
-- Executed by app_owner (MIGRATIONS_DATABASE_URL).

ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app
  REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM app_api;

ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app
  REVOKE USAGE, SELECT ON SEQUENCES FROM app_api;
