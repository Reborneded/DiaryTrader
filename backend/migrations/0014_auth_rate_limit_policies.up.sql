-- 0014_auth_rate_limit_policies (up)
-- Conservative initial policies for the authentication HTTP boundary.
-- Values are deployment defaults and must be monitored/tuned before public launch.
-- Executed by app_owner.

INSERT INTO app_rate_limit.policies
  (policy_key, window_seconds, max_requests, retention_seconds)
VALUES
  ('auth.csrf.ip',              60,  60, 86400),
  ('auth.login.ip',            300,  30, 86400),
  ('auth.login.identity',      900,   5, 86400),
  ('auth.refresh.ip',           60,  60, 86400),
  ('auth.refresh.credential',  300,  10, 86400),
  ('auth.logout.ip',            60,  30, 86400),
  ('auth.logout.session',      300,  10, 86400),
  ('auth.jwks.ip',              60, 120, 86400);
