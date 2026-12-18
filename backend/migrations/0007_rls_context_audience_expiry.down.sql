-- 0007_rls_context_audience_expiry (down)
--
-- Restores the migration-0006 setter contract. This removes explicit
-- audience/expiry fields but retains transaction binding and the 30-second
-- issued-at validation window.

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

REVOKE ALL ON FUNCTION app_security.set_user_context(
  text, uuid, integer, xid8, bigint, uuid, bytea
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_security.set_user_context(
  text, uuid, integer, xid8, bigint, uuid, bytea
) TO app_api;

DROP FUNCTION app_security.set_user_context(
  text, uuid, integer, xid8, bigint, bigint, text, uuid, bytea
);
