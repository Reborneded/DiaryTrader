-- 0017_product_analytics_events (down)
DELETE FROM app_rate_limit.policies
 WHERE policy_key IN ('analytics.event.ip', 'analytics.event.session');

REVOKE ALL ON FUNCTION app.cleanup_expired_product_events(integer) FROM app_maintenance;
DROP FUNCTION app.cleanup_expired_product_events(integer);
DROP TABLE app.product_events;
REVOKE USAGE ON SCHEMA app FROM app_maintenance;
