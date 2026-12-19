-- 0013_shared_rate_limiter (down)
-- Counter data is operational state and may be discarded on rollback.
REVOKE ALL ON FUNCTION app_rate_limit.cleanup_expired(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_rate_limit.consume(text, bytea) FROM app_api, PUBLIC;
DROP FUNCTION app_rate_limit.cleanup_expired(integer);
DROP FUNCTION app_rate_limit.consume(text, bytea);
DROP TABLE app_rate_limit.counters;
DROP TABLE app_rate_limit.policies;
DROP SCHEMA app_rate_limit;
