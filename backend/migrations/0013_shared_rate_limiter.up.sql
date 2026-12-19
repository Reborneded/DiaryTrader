-- 0013_shared_rate_limiter (up)
--
-- Shared fixed-window counters for all backend instances. Policy values are
-- provisioned separately by app_owner after deployment-specific tuning.
-- Runtime app_api can only consume a named policy with a 32-byte keyed bucket
-- digest; it cannot read policies/counters or choose thresholds.
-- Executed by app_owner.

CREATE SCHEMA app_rate_limit AUTHORIZATION app_owner;
REVOKE ALL ON SCHEMA app_rate_limit FROM PUBLIC;
GRANT USAGE ON SCHEMA app_rate_limit TO app_api;

CREATE TABLE app_rate_limit.policies (
  policy_key text PRIMARY KEY
    CHECK (policy_key ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  window_seconds integer NOT NULL
    CHECK (window_seconds BETWEEN 1 AND 86400),
  max_requests integer NOT NULL
    CHECK (max_requests BETWEEN 1 AND 1000000),
  retention_seconds integer NOT NULL
    CHECK (retention_seconds BETWEEN window_seconds AND 2592000),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE app_rate_limit.counters (
  bucket_hash bytea NOT NULL CHECK (octet_length(bucket_hash) = 32),
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count > 0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (bucket_hash, window_start),
  CHECK (expires_at > window_start)
);

CREATE INDEX rate_limit_counters_expiry_idx
  ON app_rate_limit.counters (expires_at);

REVOKE ALL ON app_rate_limit.policies, app_rate_limit.counters FROM PUBLIC;
REVOKE ALL ON app_rate_limit.policies, app_rate_limit.counters FROM app_api;

CREATE FUNCTION app_rate_limit.consume(
  p_policy_key text,
  p_bucket_hash bytea
)
RETURNS TABLE (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, app_rate_limit, pg_temp
AS $function$
DECLARE
  v_policy app_rate_limit.policies%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_window_start timestamptz;
  v_count integer;
  v_retry integer;
BEGIN
  IF p_policy_key IS NULL
     OR p_policy_key !~ '^[a-z][a-z0-9_.-]{0,63}$'
     OR p_bucket_hash IS NULL
     OR octet_length(p_bucket_hash) <> 32 THEN
    RAISE EXCEPTION 'invalid rate-limit request'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_policy
    FROM app_rate_limit.policies
   WHERE policy_key = p_policy_key;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'rate-limit policy is not configured'
      USING ERRCODE = '22023';
  END IF;

  v_window_start := to_timestamp(
    floor(extract(epoch FROM v_now) / v_policy.window_seconds)
      * v_policy.window_seconds
  );

  INSERT INTO app_rate_limit.counters AS current_counter
    (bucket_hash, window_start, request_count, expires_at)
  VALUES (
    p_bucket_hash,
    v_window_start,
    1,
    v_window_start + make_interval(secs => v_policy.retention_seconds)
  )
  ON CONFLICT (bucket_hash, window_start)
  DO UPDATE SET
    request_count = LEAST(
      current_counter.request_count + 1,
      v_policy.max_requests + 1
    ),
    expires_at = EXCLUDED.expires_at
  RETURNING request_count INTO v_count;

  v_retry := GREATEST(
    1,
    ceil(extract(epoch FROM (
      v_window_start + make_interval(secs => v_policy.window_seconds) - v_now
    )))::integer
  );

  RETURN QUERY SELECT
    v_count <= v_policy.max_requests,
    GREATEST(0, v_policy.max_requests - v_count),
    v_retry;
END
$function$;

ALTER FUNCTION app_rate_limit.consume(text, bytea) OWNER TO app_owner;
REVOKE ALL ON FUNCTION app_rate_limit.consume(text, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_rate_limit.consume(text, bytea) TO app_api;

-- Maintenance is deliberately unavailable to app_api. An operator or
-- scheduled owner-level job may call this bounded cleanup function.
CREATE FUNCTION app_rate_limit.cleanup_expired(p_batch_size integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, app_rate_limit, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  IF p_batch_size < 1 OR p_batch_size > 10000 THEN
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
REVOKE ALL ON FUNCTION app_rate_limit.cleanup_expired(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rate_limit.cleanup_expired(integer) FROM app_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON app_rate_limit.policies,
  app_rate_limit.counters TO app_owner;
