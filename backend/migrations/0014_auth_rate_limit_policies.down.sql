-- 0014_auth_rate_limit_policies (down)
-- Remove only the policy keys introduced by this migration.

DELETE FROM app_rate_limit.policies
WHERE policy_key IN (
  'auth.csrf.ip',
  'auth.login.ip',
  'auth.login.identity',
  'auth.refresh.ip',
  'auth.refresh.credential',
  'auth.logout.ip',
  'auth.logout.session',
  'auth.jwks.ip'
);
