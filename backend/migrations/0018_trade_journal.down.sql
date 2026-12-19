-- 0018_trade_journal (down)
DELETE FROM app_rate_limit.policies
 WHERE policy_key IN ('trades.api.ip', 'trades.api.session');
DROP TABLE app.trades;
