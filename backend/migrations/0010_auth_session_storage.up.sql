-- 0010_auth_session_storage (up)
--
-- Durable session, refresh-token, login-recovery and transactional audit state.
-- Runtime access is narrowly granted to app_api and constrained by forced RLS.
-- Executed by app_owner.

CREATE TABLE app.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_private.users(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  idle_expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_reason text
    CHECK (revoked_reason IS NULL OR revoked_reason IN ('logout', 'refresh_reuse')),
  refresh_binding_hash bytea,
  binding_expires_at timestamptz,
  csrf_nonce bytea,
  CONSTRAINT sessions_id_user_unique UNIQUE (id, user_id),
  CONSTRAINT sessions_expiry_order CHECK (
    created_at < idle_expires_at
    AND idle_expires_at <= absolute_expires_at
    AND created_at < absolute_expires_at
  ),
  CONSTRAINT sessions_revocation_state CHECK (
    (status = 'active' AND revoked_at IS NULL AND revoked_reason IS NULL
      AND refresh_binding_hash IS NOT NULL AND octet_length(refresh_binding_hash) = 32
      AND binding_expires_at IS NOT NULL AND csrf_nonce IS NOT NULL
      AND octet_length(csrf_nonce) = 32)
    OR
    (status = 'revoked' AND revoked_at IS NOT NULL AND revoked_reason IS NOT NULL
      AND refresh_binding_hash IS NULL AND binding_expires_at IS NULL AND csrf_nonce IS NULL)
  ),
  CONSTRAINT sessions_binding_expiry CHECK (
    binding_expires_at IS NULL OR binding_expires_at <= absolute_expires_at
  )
);

CREATE INDEX sessions_user_created_idx ON app.sessions (user_id, created_at DESC);
CREATE INDEX sessions_active_expiry_idx ON app.sessions (idle_expires_at, absolute_expires_at)
  WHERE status = 'active';

CREATE TABLE app.refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES app.sessions(id) ON DELETE RESTRICT,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  revoked_at timestamptz,
  successor_id uuid,
  successor_ciphertext bytea,
  successor_nonce bytea,
  successor_key_id text,
  retry_until timestamptz,
  rotation_request_id uuid,
  CONSTRAINT refresh_tokens_id_session_unique UNIQUE (id, session_id),
  CONSTRAINT refresh_tokens_successor_same_session_fk
    FOREIGN KEY (successor_id, session_id)
    REFERENCES app.refresh_tokens (id, session_id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT refresh_tokens_one_predecessor UNIQUE (successor_id),
  CONSTRAINT refresh_tokens_time_order CHECK (created_at < expires_at),
  CONSTRAINT refresh_tokens_rotation_state CHECK (
    (rotated_at IS NULL AND successor_id IS NULL AND retry_until IS NULL
      AND rotation_request_id IS NULL)
    OR
    (rotated_at IS NOT NULL AND successor_id IS NOT NULL AND retry_until IS NOT NULL
      AND retry_until >= rotated_at)
  ),
  CONSTRAINT refresh_tokens_ciphertext_state CHECK (
    (successor_ciphertext IS NULL AND successor_nonce IS NULL AND successor_key_id IS NULL)
    OR
    (successor_ciphertext IS NOT NULL AND octet_length(successor_ciphertext) > 16
      AND successor_nonce IS NOT NULL AND octet_length(successor_nonce) = 12
      AND successor_key_id IS NOT NULL AND successor_key_id ~ '^[A-Za-z0-9._-]{1,64}$')
  )
);

CREATE INDEX refresh_tokens_session_created_idx
  ON app.refresh_tokens (session_id, created_at);
CREATE INDEX refresh_tokens_expiry_idx ON app.refresh_tokens (expires_at);
CREATE INDEX refresh_tokens_successor_retry_idx ON app.refresh_tokens (retry_until)
  WHERE successor_id IS NOT NULL;

CREATE TABLE app.auth_initdata_replays (
  fingerprint text PRIMARY KEY
    CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  idempotency_key_hash bytea NOT NULL CHECK (octet_length(idempotency_key_hash) = 32),
  recovery_secret_hash bytea NOT NULL CHECK (octet_length(recovery_secret_hash) = 32),
  status text NOT NULL CHECK (status IN ('pending', 'issued', 'consumed', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  user_id uuid REFERENCES app_private.users(id) ON DELETE RESTRICT,
  session_id uuid,
  initial_refresh_token_id uuid,
  escrow_ciphertext bytea,
  escrow_nonce bytea,
  escrow_key_id text,
  CONSTRAINT auth_initdata_replays_expiry CHECK (created_at < expires_at),
  CONSTRAINT auth_initdata_replays_session_owner_fk
    FOREIGN KEY (session_id, user_id)
    REFERENCES app.sessions (id, user_id) ON DELETE RESTRICT,
  CONSTRAINT auth_initdata_replays_initial_token_fk
    FOREIGN KEY (initial_refresh_token_id, session_id)
    REFERENCES app.refresh_tokens (id, session_id) ON DELETE RESTRICT,
  CONSTRAINT auth_initdata_replays_state CHECK (
    (status = 'pending' AND user_id IS NULL AND session_id IS NULL
      AND initial_refresh_token_id IS NULL AND escrow_ciphertext IS NULL
      AND escrow_nonce IS NULL AND escrow_key_id IS NULL)
    OR
    (status = 'issued' AND user_id IS NOT NULL AND session_id IS NOT NULL
      AND initial_refresh_token_id IS NOT NULL AND escrow_ciphertext IS NOT NULL
      AND octet_length(escrow_ciphertext) > 16 AND escrow_nonce IS NOT NULL
      AND octet_length(escrow_nonce) = 12 AND escrow_key_id IS NOT NULL
      AND escrow_key_id ~ '^[A-Za-z0-9._-]{1,64}$')
    OR
    (status IN ('consumed', 'revoked') AND user_id IS NOT NULL AND session_id IS NOT NULL
      AND initial_refresh_token_id IS NOT NULL AND escrow_ciphertext IS NULL
      AND escrow_nonce IS NULL AND escrow_key_id IS NULL)
  )
);

CREATE INDEX auth_initdata_replays_expiry_idx
  ON app.auth_initdata_replays (expires_at);
CREATE INDEX auth_initdata_replays_session_idx
  ON app.auth_initdata_replays (session_id)
  WHERE session_id IS NOT NULL;

CREATE TABLE app.auth_audit_events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL
    CHECK (event_type IN ('session_created', 'session_revoked', 'refresh_reuse')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_user_id uuid NOT NULL REFERENCES app_private.users(id) ON DELETE RESTRICT,
  session_id uuid,
  outcome_code text NOT NULL
    CHECK (outcome_code IN ('success', 'reuse_detected')),
  correlation_id uuid NOT NULL,
  CONSTRAINT auth_audit_events_session_owner_fk
    FOREIGN KEY (session_id, actor_user_id)
    REFERENCES app.sessions (id, user_id) ON DELETE RESTRICT
);

CREATE INDEX auth_audit_events_actor_time_idx
  ON app.auth_audit_events (actor_user_id, occurred_at DESC);
CREATE INDEX auth_audit_events_session_time_idx
  ON app.auth_audit_events (session_id, occurred_at DESC)
  WHERE session_id IS NOT NULL;

-- Every user-owned table is protected even when queried outside the API layer.
ALTER TABLE app.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY sessions_owner_select ON app.sessions
  FOR SELECT TO app_api
  USING (user_id = app_security.current_user_id());
CREATE POLICY sessions_owner_insert ON app.sessions
  FOR INSERT TO app_api
  WITH CHECK (user_id = app_security.current_user_id());
CREATE POLICY sessions_owner_update ON app.sessions
  FOR UPDATE TO app_api
  USING (user_id = app_security.current_user_id())
  WITH CHECK (user_id = app_security.current_user_id());

ALTER TABLE app.refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.refresh_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY refresh_tokens_owner_select ON app.refresh_tokens
  FOR SELECT TO app_api
  USING (EXISTS (
    SELECT 1 FROM app.sessions s
     WHERE s.id = session_id AND s.user_id = app_security.current_user_id()
  ));
CREATE POLICY refresh_tokens_owner_insert ON app.refresh_tokens
  FOR INSERT TO app_api
  WITH CHECK (EXISTS (
    SELECT 1 FROM app.sessions s
     WHERE s.id = session_id AND s.user_id = app_security.current_user_id()
  ));
CREATE POLICY refresh_tokens_owner_update ON app.refresh_tokens
  FOR UPDATE TO app_api
  USING (EXISTS (
    SELECT 1 FROM app.sessions s
     WHERE s.id = session_id AND s.user_id = app_security.current_user_id()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM app.sessions s
     WHERE s.id = session_id AND s.user_id = app_security.current_user_id()
  ));

ALTER TABLE app.auth_initdata_replays ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_initdata_replays FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_initdata_replays_select ON app.auth_initdata_replays
  FOR SELECT TO app_api
  USING (
    fingerprint = NULLIF(current_setting('app.bootstrap_initdata_fingerprint', true), '')
    OR user_id = app_security.current_user_id()
  );
CREATE POLICY auth_initdata_replays_pending_insert ON app.auth_initdata_replays
  FOR INSERT TO app_api
  WITH CHECK (
    fingerprint = NULLIF(current_setting('app.bootstrap_initdata_fingerprint', true), '')
    AND status = 'pending'
    AND user_id IS NULL AND session_id IS NULL AND initial_refresh_token_id IS NULL
    AND escrow_ciphertext IS NULL AND escrow_nonce IS NULL AND escrow_key_id IS NULL
  );
CREATE POLICY auth_initdata_replays_initial_bind ON app.auth_initdata_replays
  FOR UPDATE TO app_api
  USING (
    fingerprint = NULLIF(current_setting('app.bootstrap_initdata_fingerprint', true), '')
    AND status = 'pending'
    AND user_id IS NULL AND session_id IS NULL AND initial_refresh_token_id IS NULL
  )
  WITH CHECK (
    fingerprint = NULLIF(current_setting('app.bootstrap_initdata_fingerprint', true), '')
    AND status = 'issued'
    AND user_id = app_security.current_user_id()
    AND session_id IS NOT NULL AND initial_refresh_token_id IS NOT NULL
    AND escrow_ciphertext IS NOT NULL AND escrow_nonce IS NOT NULL AND escrow_key_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM app.sessions s
       WHERE s.id = session_id AND s.user_id = app_security.current_user_id()
    )
    AND EXISTS (
      SELECT 1 FROM app.refresh_tokens r
       WHERE r.id = initial_refresh_token_id AND r.session_id = session_id
    )
  );
CREATE POLICY auth_initdata_replays_owner_consume ON app.auth_initdata_replays
  FOR UPDATE TO app_api
  USING (user_id = app_security.current_user_id() AND status = 'issued')
  WITH CHECK (
    user_id = app_security.current_user_id()
    AND status IN ('consumed', 'revoked')
    AND escrow_ciphertext IS NULL AND escrow_nonce IS NULL AND escrow_key_id IS NULL
  );

ALTER TABLE app.auth_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_audit_events_owner_insert ON app.auth_audit_events
  FOR INSERT TO app_api
  WITH CHECK (actor_user_id = app_security.current_user_id());

-- Sessions: SELECT plus UPDATE on actual state-transition columns permits
-- SELECT ... FOR UPDATE without granting blanket UPDATE or DELETE.
GRANT SELECT (
  id, user_id, status, created_at, last_used_at, idle_expires_at,
  absolute_expires_at, revoked_at, revoked_reason, refresh_binding_hash,
  binding_expires_at, csrf_nonce
) ON app.sessions TO app_api;
GRANT INSERT (
  id, user_id, status, created_at, last_used_at, idle_expires_at,
  absolute_expires_at, refresh_binding_hash, binding_expires_at, csrf_nonce
) ON app.sessions TO app_api;
GRANT UPDATE (
  status, last_used_at, idle_expires_at, revoked_at, revoked_reason,
  refresh_binding_hash, binding_expires_at, csrf_nonce
) ON app.sessions TO app_api;

GRANT SELECT (
  id, session_id, token_hash, created_at, expires_at, rotated_at, revoked_at,
  successor_id, successor_ciphertext, successor_nonce, successor_key_id,
  retry_until, rotation_request_id
) ON app.refresh_tokens TO app_api;
GRANT INSERT (
  id, session_id, token_hash, created_at, expires_at
) ON app.refresh_tokens TO app_api;
GRANT UPDATE (
  rotated_at, revoked_at, successor_id, successor_ciphertext, successor_nonce,
  successor_key_id, retry_until, rotation_request_id
) ON app.refresh_tokens TO app_api;

GRANT SELECT (
  fingerprint, idempotency_key_hash, recovery_secret_hash, status, created_at,
  expires_at, user_id, session_id, initial_refresh_token_id,
  escrow_ciphertext, escrow_nonce, escrow_key_id
) ON app.auth_initdata_replays TO app_api;
GRANT INSERT (
  fingerprint, idempotency_key_hash, recovery_secret_hash, status, created_at,
  expires_at
) ON app.auth_initdata_replays TO app_api;
GRANT UPDATE (
  status, user_id, session_id, initial_refresh_token_id,
  escrow_ciphertext, escrow_nonce, escrow_key_id
) ON app.auth_initdata_replays TO app_api;

GRANT INSERT (
  event_id, event_type, occurred_at, actor_user_id, session_id,
  outcome_code, correlation_id
) ON app.auth_audit_events TO app_api;

-- No runtime DELETE, audit reads, or broad table-level grants are provided.
REVOKE ALL ON app.sessions, app.refresh_tokens, app.auth_initdata_replays,
  app.auth_audit_events FROM PUBLIC;
REVOKE DELETE ON app.sessions, app.refresh_tokens, app.auth_initdata_replays,
  app.auth_audit_events FROM app_api;
