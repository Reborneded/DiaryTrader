-- 0012_auth_identity_lookup_functions (down)
REVOKE ALL ON FUNCTION app_security.lookup_login_recovery_session(text, bytea, bytea) FROM app_api;
REVOKE ALL ON FUNCTION app_security.lookup_refresh_session(bytea, bytea) FROM app_api;
REVOKE ALL ON FUNCTION app_security.resolve_access_telegram_id(uuid, uuid) FROM app_api;

DROP FUNCTION app_security.lookup_login_recovery_session(text, bytea, bytea);
DROP FUNCTION app_security.lookup_refresh_session(bytea, bytea);
DROP FUNCTION app_security.resolve_access_telegram_id(uuid, uuid);
