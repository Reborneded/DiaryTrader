-- 0005_revoke_broad_app_api_defaults (down)
--
-- Rollback restores the broad default grants originally introduced by 0002.
-- This is intentionally a security-regressive rollback and must not be used
-- as a normal operational recovery path.

ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_api;

ALTER DEFAULT PRIVILEGES FOR ROLE app_owner IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_api;
