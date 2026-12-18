-- 0009_trusted_telegram_user_bootstrap (up)
--
-- Keep the Telegram identity directory private. app_api can resolve only a
-- backend-signed, transaction-bound Telegram identity; it cannot enumerate
-- users or choose an identity using an unsigned Telegram ID.
-- Executed by app_owner.

CREATE TABLE app_private.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_user_id bigint NOT NULL UNIQUE CHECK (telegram_user_id > 0),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'blocked', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_authenticated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

REVOKE ALL ON TABLE app_private.users FROM PUBLIC, app_api;

CREATE FUNCTION app_security.resolve_telegram_user(
  p_key_id text,
  p_telegram_user_id bigint,
  p_backend_pid integer,
  p_transaction_id xid8,
  p_issued_at bigint,
  p_expires_at bigint,
  p_audience text,
  p_request_id uuid,
  p_signature bytea
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app_private, pg_temp
AS $function$
DECLARE
  v_key bytea;
  v_payload bytea;
  v_expected bytea;
  v_now bigint;
  v_user_id uuid;
BEGIN
  IF p_key_id IS NULL
     OR p_key_id !~ '^[A-Za-z0-9._-]{1,64}$'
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
    RAISE EXCEPTION 'Invalid Telegram identity assertion'
      USING ERRCODE = '28000';
  END IF;

  IF p_audience <> 'diarytrader:telegram-bootstrap:v1'
     OR p_backend_pid <> pg_backend_pid()
     OR p_transaction_id <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'Invalid Telegram identity assertion'
      USING ERRCODE = '28000';
  END IF;

  v_now := floor(extract(epoch FROM clock_timestamp()))::bigint;
  IF p_issued_at > v_now + 5
     OR p_issued_at < v_now - 30
     OR p_expires_at <= v_now
     OR p_expires_at <= p_issued_at
     OR p_expires_at - p_issued_at > 30 THEN
    RAISE EXCEPTION 'Invalid Telegram identity assertion'
      USING ERRCODE = '28000';
  END IF;

  SELECT k.secret
    INTO v_key
    FROM app_private.rls_context_keys AS k
   WHERE k.key_id = p_key_id
     AND (k.not_after IS NULL OR k.not_after > clock_timestamp());

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid Telegram identity assertion'
      USING ERRCODE = '28000';
  END IF;

  v_payload := convert_to(
    'diarytrader-telegram-bootstrap|v1|' ||
    p_audience || '|' ||
    p_key_id || '|' ||
    p_telegram_user_id::text || '|' ||
    p_backend_pid::text || '|' ||
    p_transaction_id::text || '|' ||
    p_issued_at::text || '|' ||
    p_expires_at::text || '|' ||
    lower(p_request_id::text),
    'UTF8'
  );

  v_expected := app_private.hmac(v_payload, v_key, 'sha256');
  IF NOT app_private.secure_bytea_equal(v_expected, p_signature) THEN
    RAISE EXCEPTION 'Invalid Telegram identity assertion'
      USING ERRCODE = '28000';
  END IF;

  INSERT INTO app_private.users (telegram_user_id)
  VALUES (p_telegram_user_id)
  ON CONFLICT (telegram_user_id) DO UPDATE
    SET last_authenticated_at = clock_timestamp()
    WHERE app_private.users.status = 'active'
  RETURNING id INTO v_user_id;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Telegram account is unavailable'
      USING ERRCODE = '28000';
  END IF;

  RETURN v_user_id;
END;
$function$;

ALTER FUNCTION app_security.resolve_telegram_user(
  text, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
) OWNER TO app_owner;

REVOKE ALL ON FUNCTION app_security.resolve_telegram_user(
  text, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION app_security.resolve_telegram_user(
  text, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
) TO app_api;
