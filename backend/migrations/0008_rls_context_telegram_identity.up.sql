-- 0008_rls_context_telegram_identity (up)
--
-- Bind the verified Telegram numeric identity and the internal application
-- UUID in the same HMAC assertion. RLS continues to use the internal UUID.

ALTER TABLE app_private.rls_contexts
  ADD COLUMN telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0);

CREATE FUNCTION app_security.set_user_context(
  p_key_id text,
  p_user_id uuid,
  p_telegram_user_id bigint,
  p_backend_pid integer,
  p_transaction_id xid8,
  p_issued_at bigint,
  p_expires_at bigint,
  p_audience text,
  p_request_id uuid,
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
     OR p_telegram_user_id IS NULL
     OR p_telegram_user_id <= 0
     OR p_backend_pid IS NULL
     OR p_transaction_id IS NULL
     OR p_issued_at IS NULL
     OR p_expires_at IS NULL
     OR p_audience IS NULL
     OR p_request_id IS NULL
     OR p_signature IS NULL
     OR octet_length(p_signature) <> 32 THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;

  IF p_audience <> 'diarytrader:postgres-rls-context:v1' THEN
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
  IF p_expires_at <= v_now OR p_expires_at <= p_issued_at THEN
    RAISE EXCEPTION 'Invalid RLS context assertion'
      USING ERRCODE = '28000';
  END IF;
  IF p_expires_at - p_issued_at > 30 THEN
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
    p_audience || '|' ||
    p_key_id || '|' ||
    p_telegram_user_id::text || '|' ||
    lower(p_user_id::text) || '|' ||
    p_backend_pid::text || '|' ||
    p_transaction_id::text || '|' ||
    p_issued_at::text || '|' ||
    p_expires_at::text || '|' ||
    lower(p_request_id::text),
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
    user_id,
    telegram_user_id
  )
  VALUES (
    p_backend_pid,
    p_transaction_id,
    p_user_id,
    p_telegram_user_id
  )
  ON CONFLICT (backend_pid, transaction_id) DO NOTHING;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RLS context already installed for this transaction'
      USING ERRCODE = '25001';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION app_security.set_user_context(
  text, uuid, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_security.set_user_context(
  text, uuid, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
) TO app_api;

DROP FUNCTION app_security.set_user_context(
  text, uuid, integer, xid8, bigint, bigint, text, uuid, bytea
);
