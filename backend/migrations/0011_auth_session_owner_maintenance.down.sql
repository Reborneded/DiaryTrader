-- 0011_auth_session_owner_maintenance (down)
-- Remove only the migration-owner maintenance policies. Runtime RLS remains.

DROP POLICY auth_audit_events_owner_maintenance ON app.auth_audit_events;
DROP POLICY auth_initdata_replays_owner_maintenance ON app.auth_initdata_replays;
DROP POLICY refresh_tokens_owner_maintenance ON app.refresh_tokens;
DROP POLICY sessions_owner_maintenance ON app.sessions;
