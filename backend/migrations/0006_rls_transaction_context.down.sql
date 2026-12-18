-- 0006_rls_transaction_context (down)
--
-- Removes the transaction-context infrastructure introduced by 0006.
-- Restores PostgreSQL's legacy PUBLIC EXECUTE default for app_owner functions;
-- this is security-regressive and must not be used as a routine rollback.

DROP EXTENSION pgcrypto;

DROP SCHEMA app_security;
DROP SCHEMA app_private CASCADE;

ALTER DEFAULT PRIVILEGES FOR ROLE app_owner
  GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
