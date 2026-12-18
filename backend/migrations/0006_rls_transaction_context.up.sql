-- 0006_rls_transaction_context (up)
--
-- Establish a private, signed, transaction-scoped identity context.
-- No business tables or tenant policies are created by this migration.
-- Executed by app_owner.

CREATE SCHEMA app_private AUTHORIZATION app_owner;
CREATE SCHEMA app_security AUTHORIZATION app_owner;

REVOKE ALL ON SCHEMA app_private FROM PUBLIC, app_api;
REVOKE ALL ON SCHEMA app_security FROM PUBLIC;
GRANT USAGE ON SCHEMA app_security TO app_api;

-- pgcrypto is a trusted extension on the supported PostgreSQL version.
-- Install it in the inaccessible private schema, never in public.
CREATE EXTENSION pgcrypto WITH SCHEMA app_private;

DO $check$
DECLARE
  v_extension_schema text;
  v_private_owner text;
  v_security_owner text;
BEGIN
  SELECT n.nspname
    INTO v_extension_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pgcrypto';

  SELECT pg_get_userbyid(n.nspowner)
    INTO v_private_owner
    FROM pg_namespace n
   WHERE n.nspname = 'app_private';

  SELECT pg_get_userbyid(n.nspowner)
    INTO v_security_owner
    FROM pg_namespace n
   WHERE n.nspname = 'app_security';

  IF v_extension_schema IS DISTINCT FROM 'app_private' THEN
    RAISE EXCEPTION 'pgcrypto must be installed in app_private';
  END IF;
  IF v_private_owner IS DISTINCT FROM 'app_owner'
     OR v_security_owner IS DISTINCT FROM 'app_owner' THEN
    RAISE EXCEPTION 'RLS security schemas must be owned by app_owner';
  END IF;
END
$check$;

CREATE TABLE app_private.rls_context_keys (
  key_id text PRIMARY KEY
    CHECK (key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  secret bytea NOT NULL
    CHECK (octet_length(secret) = 32),
  not_after timestamptz
);

CREATE TABLE app_private.rls_contexts (
  backend_pid integer NOT NULL CHECK (backend_pid > 0),
  transaction_id xid8 NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (backend_pid, transaction_id)
);

REVOKE ALL ON TABLE app_private.rls_context_keys FROM PUBLIC, app_api;
REVOKE ALL ON TABLE app_private.rls_contexts FROM PUBLIC, app_api;

-- Fixed-length comparison avoids an early-exit bytea equality comparison.
CREATE FUNCTION app_private.secure_bytea_equal(
  p_expected bytea,
  p_actual bytea
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_difference integer := 0;
  v_index integer;
BEGIN
  IF octet_length(p_expected) <> 32 OR octet_length(p_actual) <> 32 THEN
    RETURN false;
  END IF;

  FOR v_index IN 0..31 LOOP
    v_difference := v_difference |
      (get_byte(p_expected, v_index) # get_byte(p_actual, v_index));
  END LOOP;

  RETURN v_difference = 0;
END;
$function$;

CREATE FUNCTION app_security.set_user_context(
  p_key_id text,
  p_user_id uuid,
  p_backend_pid integer,
  p_transaction_id xid8,
  p_issued_at bigint,
  p_nonce uuid,
  p_signature bytea
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app_private, pg_temp
AS $function$
DECLARE
  v_key bytea;
  v_payload bytea;
  v_expected bytea;
  v_now bigint;
BEGIN
  -- Validate all caller-controlled fields before looking up or using a key.
  IF p_key_id IS NULL
     OR p_key_id !~ '^[A-Za-z0-9._-]{1,64}$'
     OR p_user_id IS NULL
     OR p_backend_pid IS NULL
     OR p_transaction_id IS NULL
     OR p_issued_at IS NULL
     OR p_nonce IS NULL
     OR p_signature IS NULL
     OR octet_length(p_signature) <> 32 THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;

  IF p_backend_pid <> pg_backend_pid()
     OR p_transaction_id <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;

  v_now := floor(extract(epoch FROM clock_timestamp()))::bigint;
  IF p_issued_at > v_now + 5 OR p_issued_at < v_now - 30 THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;

  SELECT k.secret
    INTO v_key
    FROM app_private.rls_context_keys AS k
   WHERE k.key_id = p_key_id
     AND (k.not_after IS NULL OR k.not_after > clock_timestamp());

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;

  -- Canonical UTF-8 message. Every field has a strict format and the key id
  -- alphabet excludes the delimiter.
  v_payload := convert_to(
    'diarytrader-rls-context|v1|' ||
    p_key_id || '|' ||
    lower(p_user_id::text) || '|' ||
    p_backend_pid::text || '|' ||
    p_transaction_id::text || '|' ||
    p_issued_at::text || '|' ||
    lower(p_nonce::text),
    'UTF8'
  );

  v_expected := app_private.hmac(v_payload, v_key, 'sha256');

  IF NOT app_private.secure_bytea_equal(v_expected, p_signature) THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;

  -- The primary key enforces one installed identity per backend transaction.
  -- No UPDATE path exists, including for a caller who can execute this function.
  INSERT INTO app_private.rls_contexts (
    backend_pid,
    transaction_id,
    user_id
  )
  VALUES (
    p_backend_pid,
    p_transaction_id,
    p_user_id
  )
  ON CONFLICT (backend_pid, transaction_id) DO NOTHING;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RLS context already installed for this transaction'
      USING ERRCODE = '25001';
  END IF;
END;
$function$;

-- This deferred trigger removes the context row before COMMIT completes.
-- A rollback removes the row naturally. The row is never reusable by a later
-- transaction, even when the pool keeps the same backend connection alive.
CREATE FUNCTION app_private.cleanup_rls_context()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app_private, pg_temp
AS $function$
BEGIN
  DELETE FROM app_private.rls_contexts
   WHERE backend_pid = NEW.backend_pid
     AND transaction_id = NEW.transaction_id;
  RETURN NULL;
END;
$function$;

CREATE CONSTRAINT TRIGGER rls_context_cleanup
AFTER INSERT ON app_private.rls_contexts
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION app_private.cleanup_rls_context();

CREATE FUNCTION app_security.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, app_private, pg_temp
AS $function$
  SELECT context.user_id
    FROM app_private.rls_contexts AS context
   WHERE context.backend_pid = pg_backend_pid()
     AND context.transaction_id = pg_current_xact_id()
   LIMIT 1
$function$;

-- SECURITY DEFINER entry points must never be executable by PUBLIC.
REVOKE ALL ON FUNCTION app_private.secure_bytea_equal(bytea, bytea) FROM PUBLIC, app_api;
REVOKE ALL ON FUNCTION app_private.cleanup_rls_context() FROM PUBLIC, app_api;
REVOKE ALL ON FUNCTION app_security.set_user_context(text, uuid, integer, xid8, bigint, uuid, bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_security.current_user_id() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_security.set_user_context(text, uuid, integer, xid8, bigint, uuid, bytea) TO app_api;
GRANT EXECUTE ON FUNCTION app_security.current_user_id() TO app_api;

-- New app_owner functions must not inherit PUBLIC EXECUTE in any schema.
ALTER DEFAULT PRIVILEGES FOR ROLE app_owner
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
