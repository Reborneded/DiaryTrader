-- 0012_auth_identity_lookup_functions (up)
--
-- Narrow SECURITY DEFINER lookups allow the backend to establish a verified
-- RLS identity before it can read user-scoped rows. They expose only the
-- minimum identity tuple after possession of the required bearer proofs.
-- Executed by app_owner.

CREATE FUNCTION app_security.resolve_access_telegram_id(
  p_user_id uuid,
  p_session_id uuid
)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app, app_private, pg_temp
AS $function$
  SELECT u.telegram_user_id
    FROM app.sessions s
    JOIN app_private.users u ON u.id = s.user_id
   WHERE s.id = p_session_id
     AND s.user_id = p_user_id
     AND u.status = 'active'
   LIMIT 1
$function$;

ALTER FUNCTION app_security.resolve_access_telegram_id(uuid, uuid) OWNER TO app_owner;
REVOKE ALL ON FUNCTION app_security.resolve_access_telegram_id(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_security.resolve_access_telegram_id(uuid, uuid) TO app_api;

CREATE FUNCTION app_security.lookup_refresh_session(
  p_token_hash bytea,
  p_binding_hash bytea
)
RETURNS TABLE (
  session_id uuid,
  user_id uuid,
  telegram_user_id bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app, app_private, pg_temp
AS $function$
  SELECT s.id, s.user_id, u.telegram_user_id
    FROM app.refresh_tokens r
    JOIN app.sessions s ON s.id = r.session_id
    JOIN app_private.users u ON u.id = s.user_id
   WHERE octet_length(p_token_hash) = 32
     AND octet_length(p_binding_hash) = 32
     AND r.token_hash = p_token_hash
     AND app_private.secure_bytea_equal(s.refresh_binding_hash, p_binding_hash)
     AND r.revoked_at IS NULL
     AND r.expires_at > statement_timestamp()
     AND s.status = 'active'
     AND s.idle_expires_at > statement_timestamp()
     AND s.absolute_expires_at > statement_timestamp()
     AND s.binding_expires_at > statement_timestamp()
     AND u.status = 'active'
   LIMIT 1
$function$;

ALTER FUNCTION app_security.lookup_refresh_session(bytea, bytea) OWNER TO app_owner;
REVOKE ALL ON FUNCTION app_security.lookup_refresh_session(bytea, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_security.lookup_refresh_session(bytea, bytea) TO app_api;

CREATE FUNCTION app_security.lookup_login_recovery_session(
  p_fingerprint text,
  p_idempotency_key_hash bytea,
  p_recovery_secret_hash bytea
)
RETURNS TABLE (
  session_id uuid,
  user_id uuid,
  telegram_user_id bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app, app_private, pg_temp
AS $function$
  SELECT s.id, s.user_id, u.telegram_user_id
    FROM app.auth_initdata_replays r
    JOIN app.sessions s ON s.id = r.session_id AND s.user_id = r.user_id
    JOIN app.refresh_tokens t
      ON t.id = r.initial_refresh_token_id AND t.session_id = s.id
    JOIN app_private.users u ON u.id = s.user_id
   WHERE p_fingerprint ~ '^[0-9a-f]{64}$'
     AND octet_length(p_idempotency_key_hash) = 32
     AND octet_length(p_recovery_secret_hash) = 32
     AND r.fingerprint = p_fingerprint
     AND app_private.secure_bytea_equal(r.idempotency_key_hash, p_idempotency_key_hash)
     AND app_private.secure_bytea_equal(r.recovery_secret_hash, p_recovery_secret_hash)
     AND r.status = 'issued'
     AND r.expires_at > statement_timestamp()
     AND r.escrow_ciphertext IS NOT NULL
     AND s.status = 'active'
     AND s.idle_expires_at > statement_timestamp()
     AND s.absolute_expires_at > statement_timestamp()
     AND s.binding_expires_at > statement_timestamp()
     AND s.refresh_binding_hash IS NOT NULL
     AND s.csrf_nonce IS NOT NULL
     AND t.rotated_at IS NULL
     AND t.revoked_at IS NULL
     AND t.expires_at > statement_timestamp()
     AND u.status = 'active'
   LIMIT 1
$function$;

ALTER FUNCTION app_security.lookup_login_recovery_session(text, bytea, bytea) OWNER TO app_owner;
REVOKE ALL ON FUNCTION app_security.lookup_login_recovery_session(text, bytea, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_security.lookup_login_recovery_session(text, bytea, bytea) TO app_api;
