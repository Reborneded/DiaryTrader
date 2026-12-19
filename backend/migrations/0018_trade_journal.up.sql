-- 0018_trade_journal (up)
-- Private per-user trade journal with forced RLS. Owner identity is always
-- resolved from the verified Telegram session and transaction-bound RLS context.

CREATE TABLE app.trades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_private.users(id) ON DELETE CASCADE,
  legacy_id text,
  platform varchar(100) NOT NULL DEFAULT '',
  market text NOT NULL CHECK (market IN ('regular', 'otc')),
  trade_type text NOT NULL CHECK (trade_type IN ('standard', 'binary')),
  asset varchar(40) NOT NULL CHECK (length(btrim(asset)) BETWEEN 1 AND 40),
  timeframe text NOT NULL CHECK (timeframe IN (
    'S5', 'S10', 'S15', 'S30', 'M1', 'M2', 'M3', 'M4', 'M5',
    'M10', 'M15', 'M30', 'H1', 'H2', 'H4'
  )),
  expiration text CHECK (expiration IS NULL OR expiration IN ('S5', 'S10', 'S15', 'S30', 'M1', 'M2', 'M5')),
  direction text NOT NULL CHECK (direction IN ('up', 'down')),
  amount numeric(20, 8) CHECK (amount IS NULL OR amount >= 0),
  currency varchar(8),
  result text NOT NULL CHECK (result IN ('win', 'loss', 'pending')),
  reason varchar(2000) NOT NULL DEFAULT '',
  opened_at timestamptz NOT NULL,
  entry_screenshot_key text,
  result_screenshot_key text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT trades_legacy_id_length CHECK (legacy_id IS NULL OR length(legacy_id) BETWEEN 1 AND 128),
  CONSTRAINT trades_currency_format CHECK (currency IS NULL OR currency ~ '^[A-Z0-9]{2,8}$'),
  CONSTRAINT trades_binary_expiration CHECK (trade_type = 'binary' OR expiration IS NULL),
  CONSTRAINT trades_screenshot_keys CHECK (
    (entry_screenshot_key IS NULL OR entry_screenshot_key LIKE user_id::text || '/%')
    AND (result_screenshot_key IS NULL OR result_screenshot_key LIKE user_id::text || '/%')
  )
);

CREATE UNIQUE INDEX trades_user_legacy_id_unique
  ON app.trades (user_id, legacy_id)
  WHERE legacy_id IS NOT NULL;
CREATE INDEX trades_user_opened_at_idx
  ON app.trades (user_id, opened_at DESC, id DESC);
CREATE INDEX trades_user_result_opened_at_idx
  ON app.trades (user_id, result, opened_at DESC)
  WHERE result <> 'pending';

ALTER TABLE app.trades ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.trades FORCE ROW LEVEL SECURITY;

CREATE POLICY trades_user_access ON app.trades
  FOR ALL TO app_api
  USING (user_id = app_security.current_user_id())
  WITH CHECK (user_id = app_security.current_user_id());

CREATE POLICY trades_owner_maintenance ON app.trades
  FOR ALL TO app_owner
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON app.trades FROM PUBLIC, app_api;
GRANT SELECT ON app.trades TO app_api;
GRANT INSERT (
  id, user_id, legacy_id, platform, market, trade_type, asset, timeframe,
  expiration, direction, amount, currency, result, reason, opened_at,
  entry_screenshot_key, result_screenshot_key
) ON app.trades TO app_api;
GRANT UPDATE (
  platform, market, trade_type, asset, timeframe, expiration, direction,
  amount, currency, result, reason, opened_at,
  entry_screenshot_key, result_screenshot_key, updated_at
) ON app.trades TO app_api;
GRANT DELETE ON app.trades TO app_api;

INSERT INTO app_rate_limit.policies
  (policy_key, window_seconds, max_requests, retention_seconds)
VALUES
  ('trades.api.ip', 60, 300, 86400),
  ('trades.api.session', 60, 180, 86400);
