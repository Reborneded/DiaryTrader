-- 0011_auth_session_owner_maintenance (up)
--
-- Keep FORCE RLS for runtime while allowing the dedicated migration owner
-- (app_owner) to inspect and maintain auth records. app_api receives no access
-- through these policies. app_owner remains NOBYPASSRLS.
-- Executed by app_owner.

CREATE POLICY sessions_owner_maintenance ON app.sessions
  FOR ALL TO app_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY refresh_tokens_owner_maintenance ON app.refresh_tokens
  FOR ALL TO app_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY auth_initdata_replays_owner_maintenance ON app.auth_initdata_replays
  FOR ALL TO app_owner
  USING (true)
  WITH CHECK (true);

CREATE POLICY auth_audit_events_owner_maintenance ON app.auth_audit_events
  FOR ALL TO app_owner
  USING (true)
  WITH CHECK (true);
