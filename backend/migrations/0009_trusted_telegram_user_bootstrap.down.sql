-- 0009_trusted_telegram_user_bootstrap (down)
-- Refuse to discard any established user identities during rollback.

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM app_private.users) THEN
    RAISE EXCEPTION 'Cannot roll back trusted Telegram user bootstrap while users exist';
  END IF;
END
$guard$;

REVOKE ALL ON FUNCTION app_security.resolve_telegram_user(
  text, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
) FROM PUBLIC, app_api;

DROP FUNCTION app_security.resolve_telegram_user(
  text, bigint, integer, xid8, bigint, bigint, text, uuid, bytea
);

DROP TABLE app_private.users;
