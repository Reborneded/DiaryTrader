# PostgreSQL grants and RLS security design

Date: 2026-12-19
Repository: Reborneded/DiaryTrader, branch main
Audit baseline source revision: f747ec63e3a542bce47dadcbb21c09469b2d46d4
RLS context source commit: 5089181f359016cba5f7043d6da0ae9d18f76ebf (migrations 0005-0008); Telegram bootstrap source commit: 543382f (migration 0009 and backend identity resolver)
Scope: PostgreSQL least-privilege model and private transaction-bound HMAC identity context. No business tables have been created.

## Verified database state

- Local PostgreSQL 16 database `diarytrader` has migrations 0001 through 0008 applied.
- `app` and `app_meta` remain owned by `app_owner`; `app_meta.schema_migrations` is inaccessible to `app_api`.
- `app_private` and `app_security` are owned by `app_owner`.
- `pgcrypto` is installed in `app_private`, owned by `app_owner`; it is not installed in `public`.
- Private tables `app_private.rls_context_keys` and `app_private.rls_contexts` exist. The context table stores the internal user UUID and verified Telegram numeric ID. Both private tables were empty after integration tests completed and temporary test keys were removed.
- The active setter is `app_security.set_user_context(text,uuid,bigint,integer,xid8,bigint,bigint,text,uuid,bytea)`; it and `app_security.current_user_id()` are owned by `app_owner`, SECURITY DEFINER, and have a fixed `search_path = pg_catalog, app_private, pg_temp`.
- `app_api` has USAGE on `app_security`, no USAGE on `app_private`, no SELECT on either private table, and EXECUTE only on the exact setter/getter entry points. PUBLIC has no EXECUTE on the setter.
- `app_api` remains NOSUPERUSER, NOBYPASSRLS, NOCREATEDB and NOCREATEROLE, is not a member of `app_owner`, and owns no relations.
- There are still no business tables or permanent tenant RLS policies in `app`.
- Migration 0005 revoked app_owner's broad default DML grants on future app tables and sequence grants on future app sequences. No schema-specific app default ACL for app_owner remains.
- `app_api` still inherits TEMP on the database from PUBLIC. Removing it requires reconsidering the database-level PUBLIC ACL.

## Confirmed least-privilege correction

Migration 0005 removes the blanket default table and sequence grants from app_owner to app_api. Existing objects are not modified. Future application objects must receive explicit grants in their own migrations, based on the exact operations required.

The runtime role must remain `app_api`; it must own no tables, schemas, sequences or security-definer functions and must not be a member of `app_owner` or any privileged role.

## Implemented transaction-bound identity context

Migrations 0006, 0007 and 0008 establish the private identity-context mechanism. Migration 0006 was already applied before the explicit audience/expiry enhancement was designed; it was restored to its applied definition and left immutable. Migration 0007 added explicit audience/expiry, and migration 0008 added the verified Telegram numeric ID to the signed assertion and private context row.

### Backend assertion

The backend module is `backend/src/db/rlsContext.ts`.

- The caller must pass both the verified Telegram numeric user ID and the internal application user UUID. Neither may be taken from request JSON or any client-supplied `user_id`.
- The eventual authentication middleware must validate Telegram initData or a server-validated JWT, resolve the Telegram identity to the application's internal UUID, and pass both values from that trusted principal to the transaction wrapper. The HTTP auth/session routes are not wired yet; this identity-resolution step remains future work.
- The Telegram ID is represented as a canonical positive decimal string and is bounded to PostgreSQL bigint. It is never converted through JavaScript Number.
- `withRlsContext` checks out one PoolClient, starts an explicit transaction, obtains `pg_backend_pid()` and `pg_current_xact_id()` on that connection, signs the assertion, installs it, executes the caller's work on that same client and commits.
- On callback failure it rolls back. If BEGIN, COMMIT or ROLLBACK leaves connection state uncertain, the connection is destroyed rather than returned to the pool.
- The canonical UTF-8 HMAC-SHA256 payload contains version/domain, fixed audience/purpose `diarytrader:postgres-rls-context:v1`, key ID, Telegram numeric ID, internal user UUID, backend PID, transaction ID, issued-at, explicit expiry and a random UUID request ID.
- The expiry is no more than 30 seconds after issuance. PostgreSQL also enforces a small clock-skew allowance and rejects expired assertions.
- The signing key is a separate 32-byte value configured for the backend and provisioned in `app_private.rls_context_keys` by the migration role. It must not be reused from the Telegram bot token, JWT, refresh-token or probe-cookie keys. The key table supports key IDs and `not_after` for rotation.
- No raw custom GUC is used as a trusted identity source.

### Database functions and lifecycle

- `app_security.set_user_context` is SECURITY DEFINER, owned by `app_owner`, with a fixed safe search_path. It validates all fields, positive Telegram ID, audience, expiry, backend PID and current transaction ID before verifying HMAC.
- The HMAC comparison checks all 32 bytes without an early-exit bytea equality comparison. This is fixed-work comparison logic; it is not a formal PostgreSQL constant-time guarantee.
- The setter inserts one row keyed by `(backend_pid, transaction_id)`, storing both Telegram ID and internal UUID. The primary key plus `ON CONFLICT DO NOTHING` makes a second setter call fail rather than replace the first identity.
- `app_security.current_user_id()` is a separate SECURITY DEFINER getter. It returns the internal UUID only when both backend PID and transaction ID match the current session/transaction. Tenant RLS policies should use this internal UUID.
- A deferred constraint trigger deletes the context row before COMMIT completes. ROLLBACK removes the inserted row naturally. Pool reuse therefore cannot inherit a prior transaction's identity.
- `app_api` cannot access the private schema or key/context tables directly. It can execute only the narrow setter/getter functions. PUBLIC EXECUTE is revoked.
- Function bodies use schema-qualified private objects, no dynamic SQL and a fixed search_path with `pg_temp` last.

### Migration history

- `0006_rls_transaction_context`: creates `app_private`, `app_security`, installs pgcrypto in the private schema, creates key/context tables, helper comparison, initial setter/getter and deferred cleanup trigger.
- `0007_rls_context_audience_expiry`: replaces the setter with explicit audience, expiry and request-ID fields. The down migration restores the 0006 setter contract while retaining private execution grants.
- `0008_rls_context_telegram_identity`: adds a positive bigint Telegram ID to the private context row and signs it together with the internal UUID. The down migration restores the 0007 setter and removes only the private Telegram ID field.
- The 0007 and 0008 down/up paths were exercised successfully. Migration 0006 was not edited after application.

## Adversarial verification

The backend suite reports 126 passed, 0 failed and 1 skipped (the integration test is opt-in in the normal test command). The PostgreSQL integration test was separately enabled against the local non-production development database and passed 1/1. It used a random temporary key and a random temporary probe table; both were removed. The test did not use a separate dedicated test database.

Verified integration cases:

- No context returns no tenant rows; tenant writes without context are rejected.
- User A sees only A's rows; attempts to update/delete B's rows affect zero rows; cross-tenant inserts are rejected.
- User B sees only B's rows.
- Changing `app.user_id` through `set_config` does not change the getter's identity.
- Invalid MAC, unknown key ID, wrong audience, expired assertion, expiry above 30 seconds, wrong backend PID, wrong transaction ID and tampered signature are rejected.
- A Telegram ID changed after signing is rejected, proving the numeric ID is bound into the HMAC assertion.
- A second identity cannot be installed in one transaction.
- Context rows are absent after COMMIT and ROLLBACK; reusing the same pooled backend does not reuse identity.
- `app_api` cannot read `app_private` or `app_meta`, cannot SET ROLE app_owner and cannot create permanent tables in `app`.
- The temporary tenant probe table had both ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY.
- Live role checks confirmed app_api has no privileged role attributes, membership in app_owner or owned relations.
- Setter/getter ownership, SECURITY DEFINER, fixed search_path and absence of PUBLIC EXECUTE were checked against the live database.

Additional checks passed: TypeScript typecheck, ESLint, build, `npm audit --omit=dev` (0 vulnerabilities), `git diff --check`, migrations 0007 and 0008 down/up, backend `/health` HTTP 200 and `/ready` HTTP 200.

## Remaining work and boundaries

- No production authentication route currently invokes `withRlsContext`. Do not claim end-to-end Telegram authentication or tenant RLS is complete.
- The live development key table is empty after test cleanup. Before wiring the authenticated request path, provision the same independently generated 32-byte key into the backend secret configuration and the private DB key table. Do not expose it in logs or source control.
- The RLS getter returns the internal application UUID. Trusted auth must resolve verified Telegram ID to that UUID and pass both verified values to the context wrapper.
- For JWT-authenticated requests, the future auth design must preserve a server-signed Telegram ID claim or resolve the mapping through a trusted server-side identity lookup before tenant RLS is entered. Do not query tenant tables without a context just to discover this mapping.
- No business tables or permanent RLS policies have been created. The integration probe is temporary test infrastructure, not an application table.
- Future tenant tables must use ENABLE and FORCE ROW LEVEL SECURITY, policies with both USING and WITH CHECK, explicit per-object grants, tenant-scoped unique constraints and composite foreign keys where applicable.
- Views exposed to app_api should use security_invoker semantics where supported. Materialized views need a separate isolation design.
- Database TEMP inherited from PUBLIC remains an unresolved least-privilege item.

## Next implementation order

1. Wire the existing strict Telegram initData/JWT validation into trusted authentication middleware and resolve the verified Telegram identity to an internal user UUID.
2. Provision and rotate the independent RLS HMAC key without exposing migration credentials to the runtime.
3. Add authenticated login/session/refresh/logout endpoints and call the context wrapper only from the trusted principal path.
4. Design business user/session/trade tables with explicit grants, ENABLE + FORCE RLS, tenant-scoped constraints and cross-tenant adversarial tests.
5. Integrate the frontend journal with authenticated backend APIs only after server-side isolation is proven.

## Trusted Telegram identity bootstrap (migration 0009)

Migration 0009_trusted_telegram_user_bootstrap adds a private identity directory and a narrow resolver. It does not create sessions, refresh-token rows, business tables, or tenant RLS policies.

- app_private.users stores the internal UUID, unique positive Telegram BIGINT, account status (active, blocked, deleted), creation time and last-authenticated time. It is not readable by app_api.
- app_security.resolve_telegram_user is an app_owner-owned SECURITY DEFINER function with fixed search_path = pg_catalog, app_private, pg_temp. PUBLIC EXECUTE is revoked; app_api receives EXECUTE only on this exact signature.
- The backend module backend/src/auth/telegramIdentity.ts accepts the result type of verifyInitData(), creates a separate domain-separated HMAC assertion, and binds Telegram ID, key ID, backend PID, current xid8, audience, issued/expiry timestamps (maximum 30 seconds), and a random request UUID.
- The database verifies the signature against the private key table, verifies current PID/transaction and expiry, then resolves or creates one active user. Blocked/deleted users are rejected. The raw Telegram ID is never accepted as a user-selection instruction without the backend HMAC.
- withTelegramRlsContext resolves the user and installs the existing RLS context on the same PoolClient and transaction before running scoped work.
- The resolver and user table are in the private control-plane schema; app_api has no USAGE on app_private and cannot SELECT the user directory.
- The down migration refuses to drop the directory while any user rows exist.

Verification on the local non-production PostgreSQL database:

- Migration history is 0001-0009; migration 0009 down/up completed successfully.
- Adversarial integration test passed 1/1: first login creates a UUID, repeated login resolves the same UUID, the installed RLS getter returns that UUID, malformed HMAC is rejected, blocked users are rejected, and app_api cannot read the private user table.
- After test cleanup: app_private.users, rls_context_keys, and rls_contexts each contain zero rows.
- Resolver metadata confirms owner app_owner, SECURITY DEFINER, fixed search_path, no PUBLIC EXECUTE, and exact EXECUTE grant to app_api.
- No business tables or permanent tenant policies exist.

This is identity resolution infrastructure, not a live login endpoint. The local backend .env currently has no Telegram bot token or authentication key configuration, so no production/development login key was provisioned. The actual login/session/refresh/logout routes remain future work; cookie SameSite/Domain/Origin behavior must not be finalized until frontend/API deployment topology and Telegram WebView behavior are known.

## Authentication session storage (migrations 0010-0012)

Migrations 0010-0012 extend the trusted Telegram identity bootstrap without creating business tables or permanent tenant policies.

- Migration 0010 creates app.sessions, app.refresh_tokens, app.auth_initdata_replays and app.auth_audit_events. All four tables use ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY. Runtime grants are column-scoped; app_api cannot delete sessions/tokens/replay rows, read audit contents, or update replay fingerprints/proof hashes.
- Session rows hold the internal user UUID, idle/absolute expiry, revocation state, a SHA-256 digest of the independent refresh-binding cookie, binding expiry, and a random CSRF nonce. Raw refresh/binding credentials and CSRF tokens are not stored.
- Refresh rows hold only a refresh-token digest. A rotated predecessor stores an AES-256-GCM encrypted successor, nonce, key ID, successor reference and bounded retry deadline. The encryption key ring is independent from login escrow and all other auth secrets.
- Login replay rows bind a keyed initData fingerprint to separate idempotency/recovery proof hashes and a short-lived encrypted escrow containing both the initial refresh and binding values. The escrow is invalidated on first refresh, logout, replay revocation or expiry cleanup.
- Audit rows are append-only for app_api and are inserted in the same transaction as critical session state changes.
- Migration 0011 adds FOR ALL maintenance policies only for app_owner. app_owner remains NOBYPASSRLS; app_api does not receive these policies. Migration 0010 down temporarily creates equivalent owner policies before its data-loss guard so FORCE RLS cannot hide existing rows from the guard.
- Migration 0012 adds three narrow SECURITY DEFINER lookup functions owned by app_owner: resolve_access_telegram_id(user_id, session_id), lookup_refresh_session(token_hash, binding_hash), and lookup_login_recovery_session(fingerprint, idempotency_hash, recovery_hash). Each has a fixed search_path, PUBLIC EXECUTE revoked, and exact EXECUTE granted to app_api. The refresh lookup requires both independent cookie digests; login recovery requires both proof hashes and an active, unrotated initial token.
- app_api still has no USAGE on app_private and cannot SELECT app_private.users or private HMAC keys. The lookup functions return only the minimum session/user/Telegram identity tuple needed to install a transaction-bound RLS context.
- Backend services implement initial session creation, proof-bound recovery, refresh rotation, same-successor retry within 15 seconds, replay-triggered revocation of only the affected session family, and CSRF-checked logout. Lock order is session row, refresh-token rows in ascending ID order, then replay rows in fingerprint order.

Verification on local non-production PostgreSQL:

- Migration history 0001-0012 applied; migration 0012 down/up cycle passed.
- Session storage and lookup integration test passed; lifecycle integration test passed for create, recovery, rotate, retry, replay revoke and logout.
- After test cleanup: app_private.users, app.sessions, app.refresh_tokens, app.auth_initdata_replays, app.auth_audit_events and app_private.rls_context_keys contain zero rows.
- No business tables or permanent tenant policies have been created.

HTTP auth routes are not wired yet. The local environment still has no persistent Telegram bot/auth secrets. SameSite must be explicitly configured only after Telegram WebView cookie/Origin tests; rate-limit placement must be decided before exposing auth endpoints.
