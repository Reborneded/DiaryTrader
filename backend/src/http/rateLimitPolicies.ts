/**
 * Stable policy identifiers shared by HTTP handlers and migration 0014.
 * Numeric thresholds are provisioned in PostgreSQL, never supplied by app_api.
 */
export const RATE_LIMIT_POLICIES = {
  csrfIp: 'auth.csrf.ip',
  loginIp: 'auth.login.ip',
  loginIdentity: 'auth.login.identity',
  refreshIp: 'auth.refresh.ip',
  refreshCredential: 'auth.refresh.credential',
  logoutIp: 'auth.logout.ip',
  logoutSession: 'auth.logout.session',
  jwksIp: 'auth.jwks.ip',
  analyticsEventIp: 'analytics.event.ip',
  analyticsEventSession: 'analytics.event.session',
  tradesIp: 'trades.api.ip',
  tradesSession: 'trades.api.session',
} as const;

export type RateLimitPolicyKey =
  (typeof RATE_LIMIT_POLICIES)[keyof typeof RATE_LIMIT_POLICIES];
