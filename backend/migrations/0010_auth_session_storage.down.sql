-- 0010_auth_session_storage (down)
-- Refuse rollback if any durable authentication state exists.

CREATE POLICY sessions_owner_maintenance ON app.sessions FOR ALL TO app_owner USING (true) WITH CHECK (true);
CREATE POLICY refresh_tokens_owner_maintenance ON app.refresh_tokens FOR ALL TO app_owner USING (true) WITH CHECK (true);
CREATE POLICY auth_initdata_replays_owner_maintenance ON app.auth_initdata_replays FOR ALL TO app_owner USING (true) WITH CHECK (true);
CREATE POLICY auth_audit_events_owner_maintenance ON app.auth_audit_events FOR ALL TO app_owner USING (true) WITH CHECK (true);

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM app.auth_audit_events)
     OR EXISTS (SELECT 1 FROM app.auth_initdata_replays)
     OR EXISTS (SELECT 1 FROM app.refresh_tokens)
     OR EXISTS (SELECT 1 FROM app.sessions) THEN
    RAISE EXCEPTION 'Cannot roll back auth session storage while authentication records exist';
  END IF;
END
$guard$;

DROP TABLE app.auth_audit_events;
DROP TABLE app.auth_initdata_replays;
DROP TABLE app.refresh_tokens;
DROP TABLE app.sessions;
