-- 0016_dedicated_rate_limit_maintenance (up)
-- Give the bounded cleanup capability to a dedicated login, not the API or
-- general migration credential used by unattended maintenance.
CREATE OR REPLACE FUNCTION app_rate_limit.cleanup_expired(p_batch_size integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, app_rate_limit, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'invalid cleanup batch size'
      USING ERRCODE = '22023';
  END IF;

  WITH expired AS (
    SELECT ctid
      FROM app_rate_limit.counters
     WHERE expires_at <= clock_timestamp()
     ORDER BY expires_at
     LIMIT p_batch_size
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM app_rate_limit.counters c
   USING expired e
   WHERE c.ctid = e.ctid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$function$;

ALTER FUNCTION app_rate_limit.cleanup_expired(integer) OWNER TO app_owner;
GRANT USAGE ON SCHEMA app_rate_limit TO app_maintenance;
REVOKE ALL ON FUNCTION app_rate_limit.cleanup_expired(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rate_limit.cleanup_expired(integer) FROM app_api;
GRANT EXECUTE ON FUNCTION app_rate_limit.cleanup_expired(integer) TO app_maintenance;
