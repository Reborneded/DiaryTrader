-- 0017_product_analytics_events (up)
-- Minimal first-party product analytics. No client-supplied timestamps,
-- arbitrary properties, trade data, or direct runtime reads.
-- Executed by app_owner.

CREATE TABLE app.product_events (
  event_id uuid PRIMARY KEY,
  event_type text NOT NULL
    CHECK (event_type IN ('session_started', 'app_opened', 'section_viewed')),
  section_key text
    CHECK (section_key IS NULL OR section_key IN (
      'journal', 'analytics', 'calendar', 'settings'
    )),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_user_id uuid NOT NULL REFERENCES app_private.users(id) ON DELETE RESTRICT,
  session_id uuid NOT NULL,
  schema_version smallint NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  CONSTRAINT product_events_session_owner_fk
    FOREIGN KEY (session_id, actor_user_id)
    REFERENCES app.sessions (id, user_id) ON DELETE RESTRICT,
  CONSTRAINT product_events_shape CHECK (
    (event_type = 'section_viewed' AND section_key IS NOT NULL)
    OR (event_type IN ('session_started', 'app_opened') AND section_key IS NULL)
  )
);

CREATE INDEX product_events_time_idx ON app.product_events (occurred_at DESC);
CREATE INDEX product_events_section_time_idx
  ON app.product_events (section_key, occurred_at DESC)
  WHERE section_key IS NOT NULL;
CREATE INDEX product_events_user_time_idx
  ON app.product_events (actor_user_id, occurred_at DESC);

ALTER TABLE app.product_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.product_events FORCE ROW LEVEL SECURITY;

CREATE POLICY product_events_user_insert ON app.product_events
  FOR INSERT TO app_api
  WITH CHECK (
    actor_user_id = app_security.current_user_id()
    AND EXISTS (
      SELECT 1 FROM app.sessions s
       WHERE s.id = session_id
         AND s.user_id = app_security.current_user_id()
         AND s.status = 'active'
    )
  );

CREATE POLICY product_events_owner_maintenance ON app.product_events
  FOR ALL TO app_owner
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON app.product_events FROM PUBLIC, app_api;
GRANT INSERT (event_id, event_type, section_key, actor_user_id, session_id)
  ON app.product_events TO app_api;
GRANT USAGE ON SCHEMA app TO app_maintenance;

-- Raw product events are retained for 90 days. Cleanup is bounded and
-- available only to the dedicated maintenance login.
CREATE FUNCTION app.cleanup_expired_product_events(p_batch_size integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $function$
DECLARE
  v_deleted integer;
BEGIN
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'invalid product event cleanup batch size'
      USING ERRCODE = '22023';
  END IF;

  WITH expired AS (
    SELECT ctid
      FROM app.product_events
     WHERE occurred_at <= clock_timestamp() - interval '90 days'
     ORDER BY occurred_at
     LIMIT p_batch_size
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM app.product_events e
   USING expired x
   WHERE e.ctid = x.ctid;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END
$function$;

ALTER FUNCTION app.cleanup_expired_product_events(integer) OWNER TO app_owner;
REVOKE ALL ON FUNCTION app.cleanup_expired_product_events(integer) FROM PUBLIC, app_api;
GRANT EXECUTE ON FUNCTION app.cleanup_expired_product_events(integer) TO app_maintenance;

INSERT INTO app_rate_limit.policies
  (policy_key, window_seconds, max_requests, retention_seconds)
VALUES
  ('analytics.event.ip',      60, 120, 86400),
  ('analytics.event.session', 60, 120, 86400);
