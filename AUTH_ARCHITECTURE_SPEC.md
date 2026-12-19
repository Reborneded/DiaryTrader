# DiaryTrader Authorization Architecture Specification

**Status:** implementation specification with implemented authentication foundations and HTTP routes; deployment activation remains pending
**Scope:** authentication and authorization for the DiaryTrader Telegram Mini App and backend API
**Implementation state:** migrations 0010-0015, authentication/session services, PostgreSQL rate limiting, bounded owner-side counter cleanup, and all five HTTP authentication routes are implemented. Migration 0015 is applied to the isolated PostgreSQL test database; the development database remains at migration 0014. The routes are mounted only when validated auth configuration and loaded key material are present. Deployment activation remains pending because production secrets, Telegram WebView cookie compatibility, trusted proxy CIDRs, and operational cleanup are not configured.

## 1. Purpose and boundaries

This document defines the target design and implementation status for Telegram login, access JWTs, refresh-token sessions, PostgreSQL authorization and RLS, HTTP/browser security, revocation, rate limiting, and verification.

It is not a claim that the authentication system is operational end to end. Domain API design and migration of existing local trade data remain separate follow-up work.
Security properties rely on HTTPS between clients, reverse proxies, and the backend; protected secret management; accurate system clocks; and the deployment decisions listed in §17. Telegram `initData` is a short-lived bearer credential. No replay scheme can make a stolen, unused, complete login request harmless if an attacker can race the legitimate client.

## 2. Current project state

The following are existing implementation facts, not target-state claims:

### Backend

- backend/src/auth/telegramInitData.ts verifies Telegram HMAC/freshness, rejects duplicate decoded query parameters and duplicate top-level user.id properties, and validates Telegram BIGINT identity. telegramIdentity.ts claims and resolves keyed initData replay records transactionally.
- backend/src/auth/jwt.ts implements ES256 signing, verification, and buildJwks(). Verification restricts alg to ES256, checks issuer/audience/signature/expiry, validates UUID claims and integer timestamps, and enforces a maximum five-minute lifetime.
- [backend/src/auth/tokens.ts](backend/src/auth/tokens.ts) generates 256-bit base64url refresh tokens and provides SHA-256 digest and constant-time buffer comparison helpers.
- backend/src/auth/successorCrypto.ts provides AES-256-GCM successor encryption. backend/src/auth/sessionService.ts implements transactional rotation, deterministic lock order, the 15-second retry window, family revocation, and logout.
- backend/src/auth/keys.ts loads and validates JWT, successor, login escrow, initData fingerprint, CSRF signing, rate-limit HMAC, probe, and RLS-context key material, including key IDs and matching JWT key pairs.
- [backend/src/auth/probe.ts](backend/src/auth/probe.ts) signs/verifies a cookie probe. Its module documentation says the probe has no authentication power and only detects cookie transport.
- [backend/src/auth/constants.ts](backend/src/auth/constants.ts) defines a 5-minute access token TTL, 5-minute initData max age, 1-minute future skew, 30-day refresh/idle limits, 90-day absolute session lifetime, a 15-second rotation retry window, cookie names/path, and 16 KiB auth JSON limit. Constants do not themselves enforce HTTP behavior.
- backend/src/config/env.ts validates auth configuration, JWT/successor/escrow/fingerprint/CSRF/rate-limit/probe/RLS keys, AUTH_COOKIE_SAME_SITE, trusted proxy CIDRs, and ALLOWED_ORIGINS; it exports assertAuthConfigured().
- backend/src/index.ts calls loadConfig(), requires auth configuration in production, loads auth keys when configured, and calls assertRuntimeRoleIsRestricted() before listening.
- backend/src/http/routes/index.ts registers health routes and mounts CSRF, Telegram login, refresh, logout, and JWKS routes only when validated auth configuration and loaded keys are present.
- backend/src/app.ts, backend/src/http/server.ts, backend/src/http/authSecurity.ts, and the error handler provide native node:http routing, strict cookie/header/body parsing, exact Origin and CSRF checks, auth response headers, cookie issuance/clearing, and safe error responses.
- [backend/src/db/pool.ts](backend/src/db/pool.ts) creates a `pg` runtime pool and exposes it through `Database`. [backend/src/db/guards.ts](backend/src/db/guards.ts) fails startup unless the runtime is `app_api`, has no administrative attributes/membership, and owns no application tables.
- backend/src/db/migrate.ts applies migrations with advisory locking, canonical migration-history validation, and fail-safe transaction handling.

### PostgreSQL

- [backend/db/bootstrap/01_roles.sql](backend/db/bootstrap/01_roles.sql) creates `app_owner` and `app_api`, sets both to `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`, and rejects privileged membership for `app_api`.
- [backend/db/bootstrap/02_grants.sql](backend/db/bootstrap/02_grants.sql) grants database connect to both roles, restricts schema creation to `app_owner`, and verifies `app_api` cannot create in `public`.
- [backend/db/bootstrap/03_migration_tracking.sql](backend/db/bootstrap/03_migration_tracking.sql) places migration tracking in `app_meta`, owned by `app_owner`, and denies `app_api`/PUBLIC access.
- [backend/migrations/0001_init.up.sql](backend/migrations/0001_init.up.sql) is intentionally empty. [backend/migrations/0002_app_schema.up.sql](backend/migrations/0002_app_schema.up.sql) creates `app` and grants runtime DML defaults, but creates no business tables, enables no RLS, and defines no policies. The corresponding down migration drops the currently empty application schema.

### Frontend and dependencies

- [src/hooks/useTelegram.ts](src/hooks/useTelegram.ts) calls Telegram `ready()` and `expand()`, reads `initDataUnsafe.user` for display, and uses a development fallback outside Telegram. It does not submit `WebApp.initData` to a backend.
- [src/hooks/useTrades.ts](src/hooks/useTrades.ts) stores trades in browser `localStorage`; its comments explicitly say there is no server synchronization.
- [src/App.tsx](src/App.tsx), [src/main.tsx](src/main.tsx), and the component tree do not currently wire an authentication provider/API client.
- Root [package.json](package.json) contains the React/Vite frontend dependencies. [backend/package.json](backend/package.json) already includes `pg` and `jose`, Node.js `crypto`, and `node:test`-compatible scripts. This target design does not require an additional npm dependency.
- Backend tests cover auth crypto and HTTP boundaries, migrations, RLS, Telegram identity, session lifecycle, rate limiting, and the complete HTTP auth lifecycle against a real PostgreSQL database.

## 3. Overall target architecture

1. The Telegram Mini App sends the raw `Telegram.WebApp.initData` over HTTPS to a backend login endpoint. The frontend never supplies a trusted user ID.
2. The backend verifies Telegram HMAC/freshness, then atomically resolves or creates a user, consumes an idempotency/replay record, and creates exactly one session.
3. The backend returns a short-lived ES256 access JWT in the response body and a rotating opaque refresh token in a protected cookie. The frontend retains the access token in memory only.
4. Protected API requests use `Authorization: Bearer <access-token>`. The backend validates JWT claims, establishes the verified internal user UUID as transaction-local RLS context, and executes user-scoped SQL on the same PostgreSQL client.
5. Every refresh uses both the refresh and session-bound binding cookies, exact Origin validation, CSRF protection, and transactional session state. Logout supports either a verified access JWT or a refresh+binding fallback after access expiry.
6. `app_owner` is migration-only; `app_api` is backend runtime only. User data is protected with `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
7. Existing crypto primitives remain the basis of implementation. Any change to their formats requires a concrete test or threat-model gap.

Current backend HTTP routes:

- `POST /api/v1/auth/telegram`
- `GET /api/v1/auth/csrf`
- `POST /api/v1/auth/refresh`
- `POST /api/v1/auth/logout`
- GET /api/v1/auth/jwks

The current backend routes are GET /api/v1/auth/csrf, POST /api/v1/auth/telegram, POST /api/v1/auth/refresh, POST /api/v1/auth/logout (Bearer or refresh+binding fallback), and GET /api/v1/auth/jwks.

## 4. Telegram login flow

### Accepted algorithm

1. Frontend reads `Telegram.WebApp.initData`. `initDataUnsafe` remains display-only. Before login, it obtains an anonymous CSRF token and cookie from the CSRF bootstrap endpoint described in §9.
2. Frontend generates a cryptographically random login idempotency key and a separate random recovery secret before the first request. They remain in short-lived `sessionStorage` only until login is confirmed; do not persist them in `localStorage`.
3. Frontend submits `initData`, idempotency key, recovery secret, and the CSRF token in `X-CSRF-Token` over HTTPS; the browser sends the matching CSRF cookie. First-use login uses the anonymous bootstrap token. Recovery uses a valid anonymous bootstrap token or the current session-bound token if that session's cookies are present. The endpoint enforces JSON content type, body limit, rate limit, exact Origin policy (missing Origin is rejected for browser login), and CSRF cookie/header validation before persistent work. Login must not rely on Origin or a custom header alone as a substitute for the CSRF proof.
4. Backend invokes `verifyInitData(initData, botToken, nowSeconds)` on both the initial login and every recovery retry. It validates signature and freshness before using any user field. Telegram ID remains a decimal string through SQL binding and is stored as PostgreSQL `BIGINT`; it must never be rounded through JavaScript `number`. An existing fingerprint or unexpired escrow does not bypass this verification; if the retried initData has expired, reject recovery and require a new Telegram login without extending the verifier's freshness window.
5. Backend rejects duplicate query parameter names and computes a keyed fingerprint over the canonical Telegram data-check string used by signature verification, not the raw query-string order. This prevents equivalent reordered parameter strings from bypassing the unique constraint. Use a dedicated, domain-separated fingerprint key (new secret configuration); do not reuse the probe or successor key. Store neither the input string nor its user payload as an authentication artifact.
6. In one PostgreSQL transaction, an atomic unique constraint on the fingerprint arbitrates concurrent requests:
   - first request consumes the fingerprint, upserts/fetches the user by unique Telegram ID, creates one session and its first refresh token row;
   - an identical request with the same idempotency key and recovery-secret proof may recover the same login result only within a short, configured retry TTL;
   - a request with the same fingerprint but a different idempotency key/proof is rejected as replay and creates no session.
7. Generate the session's random refresh-binding value and store only its digest on the session. Generate and store a random per-session CSRF nonce; the CSRF token is deterministically re-issuable as a signed value over session ID and nonce using the dedicated CSRF signing key described in §9. The login recovery record stores hashes of idempotency key and recovery secret, session ID, initial refresh-row ID, expiry, and a short-lived AEAD-encrypted escrow containing **both** initial refresh and binding values. Do not include the CSRF token in escrow: it is re-derived only after the recovery transaction revalidates the session, nonce, binding and initial refresh row. Use a dedicated login-escrow key and AAD scoped to replay record/session; do not reuse successor, probe, CSRF, or fingerprint key material.
8. The backend signs a fresh 5-minute access JWT, sets the initial refresh, binding, and session-bound CSRF cookies, and returns the access JWT and CSRF token in the JSON response. The CSRF cookie is readable by the frontend; the frontend sends its value in the configured CSRF header. A matching recovery retry returns the same initial refresh/binding pair only if the session, binding digest, escrow, and initial refresh row remain valid and the initial row has not been rotated or revoked; it re-derives and returns the same CSRF token without placing it in escrow. Recovery is allowed only while the submitted initData still passes `verifyInitData()` freshness checks. The first successful refresh atomically invalidates/erases login escrow. Logout, family revoke, and expiry cleanup invalidate the CSRF nonce and escrow. No separate acknowledgment endpoint is required.
9. All creation and recovery effects are atomic. If the transaction rolls back, it must not leave a consumed fingerprint without its session or a session without its refresh row.

### Why the recovery secret matters, and its limit

A unique fingerprint alone prevents creation of additional sessions, but cannot restore a lost refresh response. An idempotency key alone is not secret. Requiring a high-entropy recovery secret whose hash is stored prevents someone who only obtained `initData` from recovering an already-created refresh credential. Short-lived encrypted escrow lets a legitimate retry recover after the server committed but the HTTP response was lost.

If an attacker steals the entire first request, including `initData`, idempotency key, and recovery secret, they can race or repeat that request. TLS, client integrity, Origin/CSRF checks, and minimizing request exposure remain necessary. No server-side replay table can prove which holder of a copied bearer request is the legitimate Telegram user. A one-time fingerprint ensures the attacker cannot create unbounded sessions; it does not prevent the attacker winning the first-use race.

The initial `initData` verifier already limits accepted age to five minutes and future skew to one minute. On every recovery request, verify the submitted initData again at the current time. Set recovery escrow expiry to the earliest of its configured retry TTL, the initData freshness deadline (`auth_date + INIT_DATA_MAX_AGE_SECONDS`), and session expiry. Fingerprint/replay-record retention may follow its separately approved cleanup policy, but retained records never extend initData validity. If initData is stale, return a generic recovery failure and require a fresh Telegram login; do not increase the existing freshness window. Exact retry TTL and whether a fresh initData login reuses or creates another device/session remain owner decisions. A second tab with the same Telegram initData but a different retry proof must not create another session; it should use the existing authenticated refresh/session path if its browser already has that session's cookies, otherwise it must obtain fresh login data or follow the approved recovery flow.

### Alternatives and tests

- Reject every duplicate fingerprint: strongest/simple replay behavior, but a committed login with a lost response forces the client to obtain a new Telegram initData.
- Return the original result using only the fingerprint: convenient, but any thief holding only the signed initData could recover the credential.
- Create a new session on every retry: rejected; violates idempotence and expands session-creation abuse.

Required tests: valid/invalid signature and freshness, duplicate parameters, malformed `user`, BIGINT edges, same-fingerprint parallel transactions, identical retry proof, mismatched retry proof, lost-response recovery of both cookies, recovery after rotation rejected, escrow expiry/deletion, transaction rollback, and no raw initData/refresh/binding token in tables or logs.

## 5. Refresh token rotation flow

### Data and cryptographic rules

- Generate opaque refresh tokens using existing `generateRefreshToken()` (32 CSPRNG bytes, base64url) and persist only `hashRefreshToken(token)` output.
- Every refresh row belongs to one session and one family. A family is revoked as a unit; for the initial design, a family is one session, avoiding cross-device revocation.
- Retain existing `encryptSuccessor()`/`decryptSuccessor()` AES-256-GCM. Persist ciphertext, nonce, key ID, and required old-token/session references. AAD already binds `session_id:old_token_id:kid`.
- The successor encryption is an at-rest/retry mechanism. It is not proof of client identity and is not protection against theft of the old bearer token.
- Enforce uniqueness for token digests and successor relationships; define expiry from both token TTL and session absolute expiration.
- Issue a separate 256-bit random refresh-binding value when creating the session. Set it in an `HttpOnly` host-only cookie, with the same deployment-approved `Secure`, `SameSite`, and auth-path scope as the refresh cookie. Store only its SHA-256 digest on the session; do not reuse `PROBE_COOKIE_KEY_BASE64`, the successor encryption key, the login escrow key, or the initData fingerprint key. This is a second bearer credential, not an absolute theft defense.
- The initial login recovery escrow must contain both the initial refresh token and binding value, encrypted together with a dedicated login-escrow key and context-bound AAD. Otherwise a browser that lost both `Set-Cookie` headers could prove retry intent but could not restore the binding required by refresh. Store only hashes for refresh-token lookup and session binding; plaintext credentials exist only in process memory and the short-lived AEAD escrow.

### Transaction algorithm

1. Before opening the transaction, enforce body/content type, exact Origin, CSRF proof, rate limit, and strict cookie syntax/length. Reject duplicate cookie names and malformed base64url values.
2. Require **both** the refresh cookie and the session-bound refresh-binding cookie on **every** refresh request, including the first rotation of an active token. A rotation request ID does not replace either cookie.
3. Hash the refresh token. Make a non-locking lookup by digest only to discover the candidate `session_id`; do not trust a client-supplied session ID. If no row is found, return a generic authentication failure without revealing whether a user/session exists.
4. Begin a transaction and acquire locks in the global order defined in §6: session row first, refresh-token row(s) second, login-recovery row(s) third. Re-read and revalidate the token digest and all states after obtaining locks.
5. Before creating or returning any successor, verify that the session is active, within idle and absolute expiry, and that the supplied binding cookie has the expected format and its digest matches the session's stored binding digest. Perform digest comparison safely. Check token status and expiry in the same transaction.
6. If the token is active and unused: generate exactly one successor; store only its digest; encrypt its plaintext in the predecessor row using existing AES-256-GCM; record key ID, nonce, rotation time, retry deadline, and successor relation; update idle expiry without exceeding absolute expiry. In the same transaction invalidate the initial-login recovery escrow so it cannot later return the now-rotated initial token.
7. Commit before sending cookies. Return a newly signed 5-minute access JWT, the successor refresh cookie, the unchanged binding cookie, and the same session-bound CSRF cookie/token. Refresh does not rotate the per-session CSRF nonce or token; include the token in the response JSON so the frontend can continue sending the matching header.
8. If an already-rotated predecessor is presented before `retry_until`, return the exact same successor only if the binding cookie matches and the session remains active. Decrypt the stored successor; never mint a second branch. A rotation request ID is for client single-flight/correlation only, not a secret or identity proof.
9. If the predecessor is replayed after `retry_until`, revoke that session family and its active descendants atomically, clear the stored binding digest and any remaining recovery escrow, emit a sanitized audit event, and return a generic reauthentication-required response.
10. If binding is missing, malformed, expired according to the stored `binding_expires_at`/session expiry, or mismatched, do not create a successor, rotate a token, or revoke a session based solely on possession of the refresh cookie. Return a generic failure and record a minimized anomaly. A server cannot inspect a cookie jar's expiry metadata; it must enforce its own `binding_expires_at` and the browser normally omits an expired cookie. Require a fresh Telegram login to establish a new session; never issue a replacement binding from the refresh token alone. For a known revoked/expired session, clear all relevant cookies and do not restore credentials.
11. If the key ID is unknown or AEAD verification fails, return no token and do not silently mint a replacement. Fail closed; emit a sanitized operational event. Family revocation is based on the separately verified replay/session policy, not on treating corrupt ciphertext as proof of theft.

### Defined behavior for required cases

- **Two parallel requests:** both must present the binding cookie. Session/token row locks serialize them; one creates the successor, and the other recovers that exact successor within the window. Frontend uses a single-flight operation and reuses a request ID for retries. Database uniqueness is a second guard; there is never more than one live successor.
- **Lost refresh response after commit:** if the browser did not receive the new refresh cookie, it retries with the old refresh cookie and unchanged binding cookie. The server returns the stored same successor inside the window. If the browser lost either cookie, require reauthentication; do not reconstruct a credential from the refresh token alone.
- **Old token reuse outside the window:** revoke the session family. Do not revoke every device session by default; treat account-wide revoke as a separate user/security action.
- **Suspected theft within the window:** a rotation request ID is client-controlled and is not proof. A binding-cookie mismatch rejects the request without allowing a refresh-token-only holder to force logout. A thief who has both cookies, or controls the browser, can still refresh; the binding cookie is defense-in-depth, not absolute protection.
- **Unknown successor key ID, bad nonce/tag/AAD, or invalid ciphertext:** do not return a token and do not silently mint a replacement. Return generic reauthentication-required/unavailable response, emit sanitized operator event, and revoke the session only if the DB state independently establishes reuse or policy requires fail-closed invalidation. The existing `decryptSuccessor()` returns `undefined` for these cases; it does not itself revoke.

### Window policy

Keep the existing 15-second constant as a maximum retry/idempotency interval, not a theft defense. Store `binding_expires_at` and enforce it server-side; cap it at the session's absolute expiry. Set the browser cookie expiry to no later than that timestamp. The server cannot determine whether a presented cookie was expired in the browser, so its independent enforcement is the stored timestamp and active session state. Keep the value stable for the session so concurrent tabs using the same browser cookie can converge. On logout, replay-triggered family revocation, session expiry cleanup, or another implemented session-revocation operation, set `revoked_at`, clear the stored binding digest and recovery escrow, and expire the refresh, binding, probe, and CSRF cookies with matching scope. No response should disclose which credential failed.

The 15-second interval cannot guarantee HTTP response arrival order. The frontend must serialize login recovery, refresh, and logout for a session (single-flight in one app instance and cross-tab coordination where supported). If two committed responses containing different cookie generations are nevertheless reordered, a stale cookie may return to the browser. The server will reject it or allow only the same bound successor within the retry interval; it must never create a new branch. After the interval, reauthentication may be required. This is a residual network/client coordination risk, not something PostgreSQL row locks can eliminate.

### Alternatives and tests

- Revoke family on every duplicate: simple anti-replay behavior, but can log out a user on concurrent tabs or network retries.
- Allow repeats indefinitely: good availability, but an old stolen bearer token can recover the successor indefinitely.
- Treat any repeat inside 15 seconds as safe: rejected as an anti-theft claim; it creates a bounded replay opportunity.

Required tests: binding cookie and CSRF cookie/header are required on first and later rotation; missing/malformed/expired/mismatched binding or CSRF proof creates no successor and does not revoke a session; concurrent refresh produces one successor; post-commit response loss recovers the same successor; retry at and beyond the exact time boundary; replay-triggered family revoke; no resurrection after logout; wrong key/AAD/tag and unknown key; transaction rollback; token digest-only persistence; and lock ordering under concurrent refresh/recovery/logout.

## 6. User, session, and refresh-token model

Proposed schema, names are logical rather than existing objects:

- **users:** internal UUID primary key; unique Telegram ID `BIGINT`; profile fields; status (`active`, `blocked`, `deleted`); created/updated timestamps. Never trust profile fields to authorize actions.
- **sessions:** UUID `sid`; `user_id`; status; created, last-used, idle-expiry, absolute-expiry, revoked-at, and revocation reason. A session is one refresh family/device context.
- **sessions (binding/CSRF fields):** refresh-binding SHA-256 digest and `binding_expires_at` capped at absolute session expiry, nullable/cleared after revoke; do not store the binding cookie plaintext. Store a random per-session CSRF nonce (not the CSRF cookie/token) for deterministic re-issuance; clear it on logout, revoke, or expiry.
- **refresh_tokens:** UUID token-row ID; session/family ID; unique digest (`bytea`); created/expiry/rotated/revoked timestamps; successor reference; encrypted successor, nonce, key ID, retry deadline, and rotation request ID/fingerprint as needed.
- **auth_initdata_replays:** canonical keyed fingerprint unique and immutable; hashed idempotency/recovery proof; short expiry; encrypted initial refresh+binding response escrow, nonce, escrow key ID, and status. On the first insert, `user_id`, `session_id`, `initial_refresh_token_id`, and escrow fields are NULL and status is `pending`; after the user, session, and initial refresh row exist, the same transaction binds those references and escrow and changes status to `issued`. No raw initData or plaintext refresh/binding cookie.
- **auth_audit_events:** append-only, minimized security audit rows written in the same transaction as the security state change; no transactional outbox/dispatcher is proposed. Rate-limit counters are separate and only required if deployment ingress cannot provide shared limits.

Add DB checks for nonnegative/ordered timestamps, valid status transitions where practical, unique Telegram ID, unique refresh digest, and foreign keys. Index lookup digests and expiry/cleanup fields. Avoid storing secrets in JSON columns.

### Auth-flow transaction and lock order

Use one global order for every operation that touches a session:

1. Resolve a candidate session ID with a **non-locking** lookup by validated access-token claims, refresh-token digest, or replay fingerprint. Never accept a client-supplied session ID as authority.
2. Begin a transaction and lock the session row with `SELECT ... FOR UPDATE`.
3. Lock relevant refresh-token rows with `SELECT ... FOR UPDATE`, in stable ascending token-row ID order if more than one row is needed.
4. Lock the corresponding login-recovery/replay row(s) with `SELECT ... FOR UPDATE`, in stable ascending replay-row ID order.
5. Revalidate every predicate after locks are held; perform state changes, escrow invalidation, cookie-binding/CSRF nonce invalidation, and required minimized audit-event insertion in the same transaction; then commit.

Login's first-use path sets a transaction-local `app.bootstrap_initdata_fingerprint` to the verified request's keyed fingerprint and atomically `INSERT ... ON CONFLICT DO NOTHING`s a `pending` replay row before a user or session exists. The initial row has NULL `user_id`, `session_id`, `initial_refresh_token_id`, and escrow fields. After the unique claim succeeds, the transaction resolves/creates the user, sets `app.current_user_id` from that verified server-side result, creates the session and initial refresh row, then performs one constrained update binding those IDs and the encrypted escrow to the replay row and changing status to `issued`. The unique claim, user, session, refresh row, replay binding, and escrow commit or roll back together. The replay fingerprint and proof hashes are immutable for `app_api`; runtime has no replay-row DELETE grant.

The initial replay INSERT is authorized by a dedicated bootstrap RLS `WITH CHECK` requiring the row fingerprint to equal the transaction-local bootstrap fingerprint and all user/session/refresh/escrow references to be NULL with `status = 'pending'`. It does not depend on `app.current_user_id` and does not permit reading a user directory. The one-time bind UPDATE has `USING` restricted to that exact fingerprint and an unbound pending row; its `WITH CHECK` requires the same fingerprint, `user_id = app.current_user_id`, a session owned by that user, an initial refresh row belonging to that same session, non-NULL escrow, and `status = 'issued'`. Column grants omit `fingerprint` and proof-hash columns from UPDATE, so a used fingerprint/proof cannot be replaced. Recovery SELECT policy is separately limited to the exact bootstrap fingerprint or the verified owner/session context. Do not add a broad bootstrap policy.

On conflict, do not lock the replay row first: read its candidate session ID without a lock, then follow session → refresh row → replay row and re-check proof/status. This avoids a replay-row → session lock inversion against refresh/logout. A conflict with an uncommitted first-use INSERT waits for that transaction; after it commits, the competing request sees the fully bound row, and after rollback no partial claim remains.

This bootstrap policy relies on the existing trust boundary that `app_api` is called by trusted, parameterized backend code only after Telegram verification. Because `app.bootstrap_initdata_fingerprint` is a mutable custom GUC, RLS cannot prove verifier provenance against arbitrary SQL execution as `app_api`; no policy using that GUC alone can. If arbitrary SQL under `app_api` is in scope, this bootstrap design is insufficient and must not be presented as a defense against that threat. The minimal current constraint is to prevent arbitrary SQL through parameterized queries and retain narrow column grants; any stronger database-verifiable bootstrap capability requires a separately reviewed design, not a broad policy or privilege bypass.

Refresh, recovery, and logout all follow session → refresh row(s) → replay row(s). A refresh that rotates the initial login token also invalidates the login escrow in that same transaction. Recovery may return escrow only while the session is active, the escrow TTL and initData freshness deadline are valid, proof hashes match, `binding_expires_at` and session expiry have not passed, the decrypted binding hashes to the session's current binding digest, and the referenced initial refresh row is still active, unexpired, unrevoked, and has no successor. The CSRF token is re-derived from the locked session's nonce and is not stored in or recovered from escrow. Logout/revocation locks the same rows, revokes the family, clears binding digest, CSRF nonce, and escrow atomically. Required minimized audit events are inserted in this transaction as described in §13. No transaction sends cookies before commit.

If recovery locks first, it may commit a response with the then-current credential immediately before refresh/logout commits. The later operation wins in database state: a subsequent refresh uses the same predecessor-successor retry path, and a subsequent logout makes the session's refresh/recovery credentials unusable. An already-issued access JWT may remain usable on ordinary stateless endpoints until its five-minute expiry, as defined in §11. A delayed HTTP response can still overwrite a newer browser cookie; client-side single-flight/cross-tab coordination is required, and the server must never treat an old credential as permission to mint a second successor. Do not hold DB locks while waiting for network delivery.

### Login recovery and refresh across tabs

**Keep three separate guarantees distinct:**

- **Server state and refresh-token family:** PostgreSQL transactions, a consistent lock order (session → refresh row(s) → replay row(s)), and revalidation under lock determine whether recovery or refresh may issue a credential. Before recovery returns escrow, it must verify in that transaction that the session is active and unexpired, the binding digest and proof hashes match, escrow is still valid, and the referenced initial refresh row remains active, unexpired, unrevoked, and has no successor. Refresh must create at most one successor. A transaction that loses the state race re-reads the committed state and either returns the same still-authorized successor or fails; it must not create another branch. No database lock is held while waiting for HTTP delivery.
- **Frontend state:** an auth epoch or operation queue can prevent stale response bodies from changing the UI's current in-memory auth state, and can prevent the frontend from initiating follow-up calls based on an obsolete response. It cannot revoke a database credential or control the browser cookie jar.
- **Browser cookie processing:** the browser processes `Set-Cookie` automatically when it receives an HTTP response, including an `HttpOnly` cookie. JavaScript cannot cancel or undo that processing after receipt, and ignoring the response body does not suppress `Set-Cookie`. A browser-side epoch is therefore not protection against a stale cookie overwriting a newer cookie. The server also cannot retract an HTTP response already sent or guarantee its arrival order.

**Cross-tab coordination is an availability and UX measure, not a server security boundary.** Use same-tab single-flight for auth operations. Use Web Locks API as the preferred cross-tab mutual exclusion mechanism only when its behavior is verified in supported Telegram WebViews. `BroadcastChannel` can notify tabs of state changes or wake a waiter, but is not an atomic lock. A `localStorage` epoch is advisory state, not a reliable distributed mutex. Same-tab single-flight does not coordinate separate tabs. If no cross-tab primitive is verified, limit auth writes to one active tab or disable conflicting operations in other tabs; regardless, backend locking and state validation must preserve correctness without trusting these browser mechanisms. Do not send tokens, cookies, or recovery secrets over BroadcastChannel.

### Delayed-response scenarios

For all cases below, the database commit order—not response arrival order—determines authorization. A response may be sent after its transaction commits, and a delayed response may still cause the browser to apply its `Set-Cookie`.

1. **Recovery response arrives after a successful refresh.**
   - If refresh committed before recovery validates its state, recovery sees the initial refresh row rotated and escrow invalidated; it must issue no recovery credential or cookie.
   - If recovery committed first and its response was delayed, a later refresh may already have rotated the initial token and invalidated escrow. The delayed recovery response can still cause the browser to store the old initial refresh cookie and its matching binding cookie.
   - On the next refresh, the server checks the committed token/session state. Within the 15-second retry window, with the matching binding cookie and active session, it may return only the already-created successor. It must not create a second successor. After the window, the old token is reuse and the session family is revoked.
   - Safe recovery: before the window expires, retry through the same bound predecessor/successor path. After it expires or the family is revoked, require a new Telegram login. Do not extend the window to mask delivery delays.

2. **Refresh response arrives after a later logout.**
   - Refresh may commit a successor, then logout may commit revocation of the session/family and clear the stored binding digest and escrow. The delayed refresh response can nevertheless set its successor cookie after the logout response has cleared cookies.
   - The next request carrying that cookie is rejected because the database session/family is revoked. It must not be treated as an opportunity to restore or rotate the session. Clear cookies again on the rejection response where possible; require a new login.
   - The stale cookie does not create a second successor. Since the session is already revoked, it must not resurrect the family. The server cannot stop the browser from applying the delayed `Set-Cookie`.
   - A previously issued access JWT may remain usable on ordinary stateless endpoints until its configured expiry, as defined in §11.

3. **An old `Set-Cookie` is applied after the 15-second retry window.**
   - If the old token's rotation committed and the session remains active, the browser may store the stale cookie if its cookie expiry rules allow it. `Max-Age` is evaluated by the browser from cookie receipt, while an absolute `Expires` timestamp may already be past; the server must not rely on either behavior to enforce the rotation deadline.
   - The next request is checked against server-side `retry_until` and session state. The old token is now outside the recovery window, so the server applies the reuse policy and revokes that session family. It must not silently accept the stale token or issue a new branch.
   - Safe recovery is to clear auth cookies and perform a fresh Telegram login. Do not widen the retry window or exempt a request based only on a client request ID, response epoch, or claimed network delay.

4. **The browser applies a stale cookie after the frontend has advanced its auth epoch.**
   - PostgreSQL may contain a newer successor, a revoked session, or an active session whose predecessor remains within the retry window; the frontend epoch does not change any of these states.
   - The browser may overwrite its cookie jar with the stale response's cookie despite the frontend ignoring that response body. The next request therefore presents whichever cookie the browser actually retained, not whichever credential the JavaScript epoch considers current.
   - If the stale token is the rotated predecessor and still within the window, the backend can return only the same bound successor. If it is outside the window, the reuse policy revokes the family. If the session was logged out/revoked, reject it without resurrection. Thus a delayed response can cause reauthentication and, under the stated reuse policy, a family revocation; the design does not claim that this scenario is impossible.
   - Safe recovery: serialize operations where possible; on a rejected/revoked session, clear local access state and cookies and require fresh login. The frontend may use the epoch to ignore stale response bodies and avoid stale follow-up actions, but it must not report that this prevents `Set-Cookie`.

**Recommended coordination sequence:**

1. Keep one in-app auth queue/single-flight operation for login recovery, refresh, and logout.
2. Where available and verified in each supported Telegram WebView, acquire a Web Locks API lock around the complete auth operation, including processing its response. Tabs that cannot acquire the lock wait or refrain from starting another auth write.
3. Use `BroadcastChannel` only to notify peers that an operation started/completed or that auth state changed. Do not use it as the lock, and never broadcast credentials.
4. A browser-side auth epoch may guard UI state and follow-up requests only. Do not use `localStorage` epoch as a mutex or as proof that a `Set-Cookie` was or was not applied.
5. If Web Locks or an equivalent atomic primitive is unavailable or unverified, allow only one active tab to perform auth writes or temporarily disable competing auth actions. Same-tab single-flight alone is insufficient for cross-tab coordination.
6. Backend behavior remains correct without any frontend lock, channel, epoch, or cooperation: revalidate session, refresh row, binding, replay/escrow state under the agreed PostgreSQL lock order; issue no credential from stale/revoked state; create no second successor; resolve the losing transaction from committed database state.

The 15-second interval is a bounded idempotent-recovery window, not a guarantee that an HTTP response will arrive or be applied within that time. PostgreSQL locks prevent competing transactions from creating separate successor branches, but cannot impose browser response ordering or cancel a response already sent. Stale-cookie application is a residual browser/network risk; after the retry window, the unchanged reuse policy may revoke the family and require reauthentication.

## 7. PostgreSQL roles, grants, and RLS

### Role invariants

- `app_owner`: only migration execution; owns `app` schema and application tables. It must not be used by HTTP/runtime connections.
- `app_api`: only backend runtime; no superuser, `BYPASSRLS`, `CREATEDB`, `CREATEROLE`, privileged role membership, DDL, or ownership of application tables.
- Both roles remain `NOBYPASSRLS`; preserve and extend existing fail-closed startup guard. Existing bootstrap role files already set these role attributes.
- [backend/migrations/0002_app_schema.up.sql](backend/migrations/0002_app_schema.up.sql) currently grants all DML operations on every future table, and sequence usage/select, to `app_api`. The target migration should revoke those broad defaults for `app_owner` and grant only the needed table/column operations explicitly in each migration. Do not rely on default DML grants as the auth bootstrap design.

### RLS rules

- Enable and force RLS on every user-owned table: `ALTER TABLE ... ENABLE ROW LEVEL SECURITY; ALTER TABLE ... FORCE ROW LEVEL SECURITY;`.
- Policies compare row ownership to transaction-local `app.current_user_id`; both read/write visibility and insert/update checks must be covered.
- For ordinary `SELECT`/`UPDATE`/`DELETE`, `USING` determines which existing rows are visible or targetable. `WITH CHECK` constrains inserted rows and the new row version from `UPDATE`; define both where applicable so a permitted update cannot transfer ownership. For `INSERT ... ON CONFLICT DO UPDATE`, review the insert and update policies together, including the conflict row and resulting row.
- Backend derives the UUID only from a successfully verified JWT (`sub`) or from the just-verified Telegram identity mapped by the server. Never read a user ID for authorization from request body, query, cookie, or unverified Telegram frontend data.
- Acquire a `PoolClient`, begin transaction, set context with parameterized `SELECT set_config('app.current_user_id', $1, true)` (or equivalent `SET LOCAL`), perform all scoped queries on that same client, commit/rollback, release. The `true` transaction-local flag is mandatory; do not leave session-level GUC state on a pooled connection.
- Auth-bootstrap operations are separate, narrow queries and policies. Do not create a broad policy that allows `app_api` to read all users or arbitrarily set identity.

### Safe first-user bootstrap

Before the internal UUID exists, the server has only a Telegram identity authenticated by `verifyInitData()`. In a minimal transaction:

1. Verify and canonicalize `initData` in application code; derive the Telegram ID only from `verifyInitData()` output. Do not accept the ID as an authorization input from the frontend.
2. In one transaction on one runtime `PoolClient`, set the transaction-local `app.bootstrap_initdata_fingerprint` to the keyed fingerprint computed from the verified request, then atomically insert a `pending` replay row with NULL user/session/initial-refresh references and NULL escrow. The replay row is a narrowly scoped auth-control record, not a user directory. Its initial INSERT is allowed by the exact-fingerprint bootstrap `WITH CHECK` policy; `app.current_user_id` is not set yet.
3. If the unique fingerprint conflicts, do not modify it or make a second session. Use the restricted conflict/recovery path from §6: look up the candidate session without a lock, acquire locks in the global order, and re-check the proof and committed replay state.
4. For a first-use claim, set a transaction-local bootstrap context from the verified Telegram ID, for example `set_config('app.bootstrap_telegram_id', $1, true)`. This is an application assertion, not an unforgeable DB credential.
5. Perform a constrained `INSERT ... ON CONFLICT`/lookup using a unique Telegram ID. Return only the internal UUID and required status; update only approved profile columns. Apply a bootstrap RLS policy that exposes at most the row whose Telegram ID matches the transaction-local bootstrap context. Do not permit `SELECT` of every user. Prefer this atomic UPSERT over a separate `SELECT ... FOR UPDATE` on `users`.
6. Set `app.current_user_id` with parameterized `set_config('app.current_user_id', $1, true)` using only the returned server-side UUID. Create the session, binding digest, initial refresh row and encrypted recovery escrow under their own narrowly scoped policies.
7. Update the still-pending replay row exactly once to set its verified user/session/initial-refresh references and escrow and mark it `issued`. RLS `USING` must match only the unbound row for the transaction-local fingerprint; `WITH CHECK` must retain that fingerprint and require that the new user, session, and refresh row all belong together under `app.current_user_id`. The `app_api` grant excludes updates to fingerprint/proof hashes and excludes DELETE.
8. Commit the fingerprint claim, user, session, token, replay binding and escrow as one atomic unit; rollback all on any failure.

#### Bootstrap mechanism comparison and recommendation

| Mechanism | Assessment |
|---|---|
| **Narrow column grants + per-row RLS bootstrap policy (recommended)** | Keep `app_api` as the runtime role. Grant only the columns and operations needed for the upsert/result (for example, insert/update allowed Telegram profile columns and select the internal UUID/Telegram ID); use RLS predicates to limit visible user rows to the verified Telegram ID context. Give replay/session tables separate narrow policies and grants. This avoids broad user-directory reads and avoids a new runtime role. It still trusts the backend to set the context only after verification. |
| Separate bootstrap/staging table | Can isolate Telegram-ID lookup fields from user profile data and limit the bootstrap surface. It duplicates identity/mapping state, requires uniqueness/foreign-key consistency and cleanup rules, and still needs a way for `app_api` to scope reads to one verified request. A staging row or GUC is not itself proof that Telegram signed the ID. Use only if column separation or table-level auditing justifies the extra schema. |
| Controlled database function | A `SECURITY INVOKER` function can encapsulate the same narrowly granted/RLS-protected operations but does not add trust. A `SECURITY DEFINER` function that accepts a Telegram ID from `app_api` is unsafe: the database cannot know the application verified `initData`, so an arbitrary caller could choose another ID. Do not use it absent a separately authenticated proof verifiable inside PostgreSQL; no such mechanism exists in the current project. |
| Separate runtime bootstrap role/pool | Could reduce the blast radius of ordinary data endpoints, but adds credentials, connection management, role grants and deployment complexity. It does not prove a Telegram ID by itself; a compromised bootstrap endpoint/pool can still assert an arbitrary ID. Treat as optional isolation only if the threat model warrants it. |

This recommendation is conditional on the explicit trust boundary that `app_api` is used by trusted, parameterized backend code and that application SQL injection/compromise is addressed separately. PostgreSQL custom GUCs can be set by SQL running as `app_api`; an attacker with arbitrary SQL execution can change `app.bootstrap_telegram_id`, `app.bootstrap_initdata_fingerprint`, or `app.current_user_id`. Therefore the row policy blocks accidental broad reads and missing filters, but does not independently prove Telegram verification or defend against arbitrary SQL under `app_api`. Never describe the GUC as an identity credential.

For table grants, revoke the existing broad `ALTER DEFAULT PRIVILEGES ... GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_api` and sequence defaults for future objects. Then add explicit grants per table in each migration; use column-level grants for bootstrap access where feasible and separate table privileges for normal user-scoped operations. Sequences should be granted only where an identity/default actually needs them. Keep all tables owned by `app_owner`, keep both roles `NOBYPASSRLS`, and preserve the existing runtime-role startup guard.

### Runtime permission matrix (proposed; verify exact SQL under `app_api`)

PostgreSQL requires `SELECT` plus `UPDATE` privilege on at least one column of each table targeted by `SELECT ... FOR UPDATE`. Grant only the actual state-transition columns that the runtime must update; do not grant table-wide UPDATE or an unrelated dummy column solely to make locking work. `RETURNING` requires `SELECT` privilege on returned columns. `INSERT ... ON CONFLICT DO UPDATE` requires the relevant INSERT and UPDATE column privileges, plus SELECT on columns read by expressions/conditions or returned. RLS policies must independently authorize the proposed and existing rows.

| Table | Runtime operations / minimum grant intent | RLS / least-privilege boundary |
|---|---|---|
| `users` | Bootstrap `INSERT` on Telegram ID and approved profile columns; `UPDATE` only on approved profile columns; `SELECT` only on internal UUID, Telegram ID, status, and profile fields actually needed by the UPSERT/`RETURNING`. Do not use `SELECT ... FOR UPDATE` on this table; rely on the unique Telegram ID constraint and atomic `ON CONFLICT`. | Bootstrap `WITH CHECK` and conflict `USING`/`WITH CHECK` must scope the operation to the transaction-local verified Telegram ID. Normal reads/updates scope to `app.current_user_id`; no directory-wide SELECT. |
| `sessions` | `SELECT` required session columns; `INSERT` required creation columns; `UPDATE` only state-transition columns (status, timestamps, expiry, binding digest/expiry, CSRF nonce, revocation fields). Row locking requires `SELECT` and UPDATE privilege on at least one of these actual columns. No runtime `DELETE` by default. | `USING` limits existing rows to the session owner; `WITH CHECK` prevents changing `user_id` or moving a row outside the caller's scope. Bootstrap can insert only the session for the newly resolved user. |
| `refresh_tokens` | `SELECT` only digest lookup/state/ciphertext columns needed by the service; `INSERT` creation columns; `UPDATE` only rotation/revocation/successor/ciphertext/retry fields. Row locking requires `SELECT` plus UPDATE privilege on at least one actual transition column. No runtime `DELETE` by default. | `USING` and `WITH CHECK` bind rows to a session owned by `app.current_user_id`; service transactions must also verify the locked session is active. |
| `auth_initdata_replays` | `INSERT` only the initial fingerprint/proof hashes/expiry/status and nullable link/escrow columns; `SELECT` only exact-fingerprint conflict and recovery-validation fields; `UPDATE` only the one-time nullable user/session/initial-refresh links, status, and escrow lifecycle columns. Do not grant UPDATE on fingerprint/proof hashes or runtime DELETE. If rows are locked with `FOR UPDATE`, grant UPDATE on an actual lifecycle column as well as required SELECT. Do not grant general user-directory or token-table access through this table. | Initial INSERT `WITH CHECK` requires the transaction-local exact fingerprint and NULL links/escrow with pending status. Bind UPDATE `USING` permits only that matching unbound row; `WITH CHECK` preserves the fingerprint and requires the verified `app.current_user_id`, an owned session, a refresh row from that session, non-NULL escrow, and issued status. Recovery `USING` is limited to the exact bootstrap fingerprint or linked verified owner/session. Keep these policies separate from ordinary user-table policy; no broad bootstrap policy. |
| `auth_audit_events` (chosen, no outbox) | `INSERT` only on event ID/type/time/actor and minimized metadata columns. No runtime SELECT, UPDATE, DELETE, or `FOR UPDATE`. | `WITH CHECK` requires `actor_user_id = app.current_user_id`; no secrets or free-form request payloads. Events before a verified actor exists go only to sanitized operational logs. |

This matrix describes the intended privilege shape, not verified executable grants. Exact SQL must be tested using the same statements and transaction order as implementation, connected strictly as `app_api`; running as `app_owner`, a table owner, or superuser does not prove runtime access. Integration tests must cover the `users` UPSERT/conflict path and `RETURNING`, session/token/replay `SELECT ... FOR UPDATE` followed by updates to only granted columns, each RLS policy's `USING`/`WITH CHECK`, and denied unrelated-column/table operations. Replay-linkage RLS may need to reference only `sessions(id, user_id)` and `refresh_tokens(id, session_id)` to prove the foreign references belong together; grant those column-level SELECT privileges only if required by the exact policy/query, and test them as `app_api`. PostgreSQL may require additional SELECT privileges when a concrete statement references further columns; add only those demonstrated by the exact query and test.

For normal user operations, always acquire one `PoolClient`, begin a transaction, set `app.current_user_id` with `set_config(..., true)`, execute all protected queries on that same client, commit/rollback, and release it. Do not set session-level context on a pooled connection. For bootstrap, use only a narrowly scoped transaction-local bootstrap context and policies; after the UUID is obtained, set normal user context before session/user-owned rows are created.

### Custom GUC limit

RLS with `app.current_user_id` protects against missing application-level tenant filters when the backend constructs trusted SQL. A custom GUC is not an unforgeable identity credential: code executing arbitrary SQL with `app_api` can generally set a custom setting. Consequently RLS is not an independent barrier to arbitrary SQL injection or a fully compromised runtime. Maintain parameterized SQL, minimal grants, safe query construction, and tests for identity propagation.

## 8. HTTP security middleware

The current app is a dependency-free `node:http` stack. Preserve this stack unless a concrete requirement justifies a framework.

Proposed request order:

1. Assign/validate request ID and apply safe baseline security headers.
2. Enforce request target/method and content-type policy.
3. Apply body-size and read-time limits before buffering/parsing JSON. Use current 16 KiB auth limit as initial value; do not assume it applies to future trade/image endpoints.
4. For browser state-changing operations, validate exact Origin and CSRF proof before DB effects.
5. Apply endpoint-specific rate limits.
6. Authenticate bearer JWT where required; establish verified user context only inside the database transaction.
7. Route and handle errors with the existing generic 5xx response policy.

Reject malformed/oversized bodies, unexpected content types, ambiguous duplicate security headers/cookies, invalid Origin syntax, and unsupported methods. Do not log request bodies, cookies, Authorization headers, raw `initData`, refresh tokens, CSRF secrets, database URLs, or cryptographic key material. Existing [backend/src/app.ts](backend/src/app.ts) logs error messages without request data; retain that property and prevent auth errors from embedding credentials in exception text.

Security headers should include appropriate `X-Content-Type-Options`, a suitable `Referrer-Policy`, and a deployment-compatible CSP/frame policy. Do not blindly set `X-Frame-Options: DENY` or a restrictive CSP until Telegram WebView loading requirements and embed behavior are verified. TLS is enforced at the edge; backend trust of forwarded scheme/client IP must be explicitly configured.

## 9. Cookies, Origin, and CSRF

### Cookie rules common to both topologies

- Refresh cookie: `HttpOnly`, `Secure` in production, explicit `SameSite`, `Path=/api/v1/auth`, no `Domain` unless deployment proves it necessary, and bounded Max-Age not exceeding refresh/session expiry.
- Refresh-binding cookie: separate random per-session value, `HttpOnly`, `Secure` in production, host-only, same approved `SameSite` and auth path; store only its hash in the session row. It is an additional bearer factor for retry recovery, not proof against compromise of the browser or theft of both cookies.
- CSRF cookie: signed CSRF token, **not** `HttpOnly` because the frontend must send the same value in a custom request header; `Secure` in production, host-only, and deployment-approved `SameSite`/auth-path scope. The token is not an authentication credential. Bind it to the session using a random nonce stored on the session and a dedicated CSRF signing key; store neither the cookie value nor the signing key in login escrow.
- Prefer a host-only cookie. A `__Host-` prefix is a possible production hardening if the path requirement can be changed to `/`; it cannot be used with the current proposed narrow `/api/v1/auth` path because `__Host-` requires `Path=/`. Decide intentionally rather than silently widening scope.
- Access JWT is returned in JSON and retained in frontend memory only; never put it in `localStorage`.
- CSRF token: use a separate CSRF signing key and a signed double-submit token (readable CSRF cookie plus matching custom request header), in addition to strict Origin validation. For an authenticated session, derive it deterministically from the session ID and stored random CSRF nonce; this permits safe re-issuance without putting the CSRF token in escrow. Do not reuse the probe key or treat `dt_probe` as CSRF protection. State-changing login, recovery, refresh, and logout requests require the CSRF cookie/header proof; refresh and binding cookies never replace it.
- Cookie clearing must use matching Path/Domain/SameSite scope.

### CSRF lifecycle

1. **Before login:** frontend calls an idempotent `GET /api/v1/auth/csrf` bootstrap endpoint. Before setting any cookie or returning a token, it requires exactly one syntactically valid `Origin` matching the configured exact allowlist. It then sets a short-lived anonymous signed CSRF cookie and returns the same token in JSON. The frontend keeps the value in memory and sends it in `X-CSRF-Token` with the matching cookie on Telegram login. The endpoint does not authorize or mutate an account/session.
2. **Successful Telegram login:** after the database transaction creates the session and its CSRF nonce, the response replaces the anonymous CSRF cookie with the session-bound token and returns that token in JSON alongside the access JWT. Frontend uses the JSON value for the header; it need not read a cross-origin cookie directly.
3. **Login recovery:** recovery requires a valid CSRF cookie/header pair and exact Origin. The CSRF value is not part of recovery escrow. After all session/refresh/escrow checks pass, the server derives the same token from the locked session nonce, resets the cookie, and returns it in JSON. If refresh and binding cookies remain but the CSRF cookie or in-memory token was lost, call `GET /api/v1/auth/csrf` to re-derive the active session-bound token. If those session cookies are unavailable (for example, the original login response was not applied), call the bootstrap endpoint for an anonymous token. Recovery accepts only a valid anonymous proof or a valid token bound to the active candidate session; it still requires fresh Telegram initData and the matching recovery proof.
4. **Refresh:** successful refresh does not rotate the session CSRF nonce/token. It may reissue the same CSRF cookie and includes the same token in JSON; this avoids invalidating other tabs. CSRF must be verified before refresh changes state.
5. **Lost CSRF cookie with refresh and binding cookies intact:** frontend calls `GET /api/v1/auth/csrf`. Before issuing any token or cookie, the endpoint requires exactly one syntactically valid `Origin` matching the configured exact allowlist. It then validates both refresh and binding cookies, resolves their common session, and checks that the session is active, not revoked, and within idle and absolute expiry, that the refresh credential is eligible under the existing token-state rules, and that the binding digest and binding expiry match the session. It derives the existing session-bound CSRF token only after these checks. The endpoint is read-only/idempotent: it must not rotate refresh, update last-used/idle expiry, or change session/account state. It returns the token in JSON and sets the CSRF cookie only for the allowlisted Origin; use `Cache-Control: no-store` and `Vary: Origin`. If both session cookies are absent, it may issue the anonymous bootstrap token only after the same Origin check. A partial, malformed, invalid, expired, unknown, or mismatched session-cookie pair is rejected without returning a token or setting a cookie; do not silently downgrade it to anonymous bootstrap.

   Unknown, malformed, or missing Origin is rejected by default without CSRF-token JSON, `Set-Cookie`, or `Access-Control-Allow-Origin`. If a supported Telegram client is verified to omit Origin, any narrowly scoped exception requires owner approval and a compatibility test; do not fall back to Referer alone. Never place the token in a URL, query string, logs, error text, redirect, or a response header such as `X-CSRF-Token`; JSON is the only JavaScript-readable delivery, alongside the explicit CSRF `Set-Cookie`. This GET endpoint only re-issues a proof for an eligible session; refresh and binding cookies do not replace the CSRF cookie/header proof required by state-changing login, recovery, refresh, or logout requests.
6. **Logout, revoke, or expiry:** logout/revoke clears the session nonce in the same transaction as revocation; an expired session fails CSRF validation even before cleanup. Expire the CSRF cookie with matching scope on logout/revoke and when an expired/revoked session is encountered. A stale cookie may remain in an offline browser until it next contacts the API, but it cannot authorize a request because server-side session state/expiry is checked.

The anonymous bootstrap token and session-bound CSRF token use the dedicated CSRF signing key with distinct domain separation. The per-session nonce is not the refresh-binding value and is not included in recovery escrow. Re-issuance is deterministic only for the same active session; it does not recover an expired/revoked session.

Secret-purpose separation: the session binding value and login recovery secret are independently random per-session/per-login values whose hashes are stored; neither is an encryption key. The initData fingerprint HMAC key, login escrow AEAD key, refresh-successor AES key, CSRF signing secret, Telegram bot token, JWT private keys, rate-limit HMAC key, RLS-context key, and cookie-probe key have distinct purposes and must not be reused across those purposes. AuthConfig/AuthKeys validate and load these separate key sets; persistent production provisioning, rotation, and retention rules remain deployment tasks.

### Scenario 1: same-origin reverse proxy

Preferred deployment when operationally available: serve frontend and API on one HTTPS origin, with reverse proxy routing `/api/` to backend. This simplifies CORS and cookie behavior.

- Disable cross-origin credential sharing; same-origin requests include credentials as needed.
- Still validate Origin on state-changing browser requests against the exact public origin; same-origin is not a reason to omit CSRF.
- Choose `SameSite` after verifying how Telegram WebViews treat the Mini App context and auth requests. A same-origin public URL does not by itself prove every WebView request has ordinary top-level-site semantics.
- Keep host-only cookies and avoid `Domain`.
- Trust forwarded headers only from the known proxy; configure the proxy to overwrite, not append untrusted, origin/scheme/client address inputs.

### Scenario 2: frontend and API on different origins

- Configure an exact allowlist of frontend origins (scheme, host, port); no wildcard with credentials. ALLOWED_ORIGINS is validated and enforced by the auth HTTP handlers.
- Return the exact validated origin, `Access-Control-Allow-Credentials: true` only if required, `Vary: Origin`, and a narrow method/header list. Never reflect arbitrary origins.
- For credentialed cross-origin auth/CSRF requests, return the CSRF token in JSON and use `credentials: include`; JavaScript cannot read a cookie belonging to a different origin. Do not expose refresh or binding cookie values to JavaScript.
- Frontend requests use credentials only for refresh/logout and the login flow if needed. Access JWT remains in Authorization header.
- If origins are cross-site, browser cookie policy may require `SameSite=None; Secure`; this is conditional, not the current final choice. It increases dependence on strict Origin checks and CSRF tokens, and some embedded browsers may block third-party cookies.
- If origins are merely different but same-site, browser cookie behavior differs from cross-site; validate actual host/scheme topology rather than treating all different origins identically.
- If the supported Telegram WebView blocks the required cookie, fail explicitly and present a supported recovery/re-authentication path; do not silently fall back to localStorage refresh tokens.

### CORS preflight (`OPTIONS`)

- For cross-origin requests, accept preflight only when `Origin` exactly matches the configured allowlist, including scheme, host, and port. Unknown or malformed origins receive a rejection (for example, 403) and never receive `Access-Control-Allow-Origin`.
- Allow only the methods required by the routes (`GET`, `POST`, and `OPTIONS` for preflight). Allow only the required request headers: `Authorization`, `Content-Type`, `X-CSRF-Token`, and `Idempotency-Key` only if the endpoint actually uses it as a header. Add a header only when an implemented endpoint needs it.
- Return the exact allowlisted origin and `Vary: Origin`. Return `Access-Control-Allow-Credentials: true` only when cross-origin browser requests actually need cookies; never combine credentials with wildcard origin.
- Preflight is configuration-only: no database query, session lookup, rate-limit mutation, cookie issuance, or other application state change. It must not require authentication cookies because browsers generally omit credentials on preflight.
- Same-origin requests do not need CORS headers. If an `OPTIONS` request has no Origin or an unknown Origin, do not treat it as an authenticated API operation; reject or return a non-CORS response without side effects.

### Missing Origin

For browser state-changing cookie-authenticated requests, missing Origin is rejected by default. If a supported Telegram client demonstrably omits Origin, decide on a narrowly scoped alternative using verified Fetch Metadata and the CSRF proof, with an explicit compatibility test. Do not allow missing Origin globally or infer trust from `Referer` alone. Non-browser server-to-server calls should use a separate authentication contract, not this cookie route.

### Deployment facts required before production settings

Confirm public frontend/API scheme, hostnames, ports, same-origin/same-site/cross-site relationship, reverse proxy and TLS termination, trusted proxy addresses, CORS needs, allowed development/preview origins, supported Telegram Web/Mobile/Desktop/WebView clients, observed Origin and cookie behavior, iframe/CSP requirements, and whether third-party cookies are available. **Do not finalize SameSite or Domain before these facts are known.**

## 10. Access JWT and JWKS

- Keep ES256/P-256 and the existing `jose` dependency.
- Access lifetime is 300 seconds as already defined in `ACCESS_TOKEN_TTL_SECONDS`.
- Claims: `iss` (configured issuer, string), `aud` (configured audience, string or defined array), `sub` (internal user UUID, string), `sid` (session UUID, string), `exp` (integer NumericDate), `iat` (integer NumericDate), and `jti` (UUID). Validate presence and exact types; require UUID format for `sub`, `sid`, and `jti`; require `exp > iat`; require `exp - iat <= ACCESS_TOKEN_TTL_SECONDS` (300 seconds); require `iat <= now + allowed clock skew` and `now - iat <= ACCESS_TOKEN_TTL_SECONDS + allowed clock skew`; and require `exp > now` under the selected verifier clock tolerance. This rejects arbitrarily old issuance times as well as overlong lifetimes.
- `alg` and `kid` are JOSE protected-header parameters, **not JWT payload claims**. Require `alg === ES256`, a non-empty known `kid`, and key type/curve appropriate for ES256; reject `none`, algorithm substitution, unknown key IDs, malformed headers, or duplicate/ambiguous token forms.
- Verify signature, configured issuer and audience, expiration, and required claims using `jwtVerify()` plus explicit post-validation. Existing `verifyAccessToken()` currently explicitly validates only `sub`/`sid` after `jwtVerify`; add strict checks as part of implementation only with tests.
- JWKS endpoint serves `buildJwks()` output containing public keys only. Set a deliberate cache policy that allows key rotation without long stale-key windows.
- **Planned rotation:** publish the new public key before signing with the new `kid`; deploy/activate the new private key; retain old public keys until all tokens they signed have expired plus clock skew and cache/deployment margin; then remove old key material according to policy. Never publish private key fields. Keep successor-key rotation independent from JWT signing-key rotation.
- **Emergency response to private-key compromise:** immediately stop signing with the compromised key and remove its `kid` from every verifier's accepted-key set and from JWKS; coordinate deployment/config rollout and JWKS cache invalidation across all instances. Treat every access token signed by that key as invalid, including legitimate tokens, and require affected clients to reauthenticate/refresh under a non-compromised key. Revoke associated sessions or require a session-state check where immediate containment is needed; a 5-minute TTL alone is not sufficient while verifiers still trust the compromised public key. Provision and publish a replacement key through the approved secret-management process. Define operator ownership and propagation/verification steps before production; do not retain the compromised public key merely to preserve old sessions.

## 11. Logout and session revocation

One logout endpoint supports two explicit ways to revoke only the caller's current session:

- `POST /api/v1/auth/logout`: requires a valid access JWT. Derive `sid` and `sub` only from the verified JWT, lock that session, and verify its owner. Never accept a session ID from request body/query as authority.
- `POST /api/v1/auth/logout`: fallback that does **not** require a valid access JWT. Require the refresh cookie, session-bound binding cookie, exact Origin, and CSRF proof. Hash the refresh token, use a non-locking digest lookup to discover the candidate session, then lock/revalidate session and token rows and compare the binding digest. Derive the target session exclusively from the database row matching the presented refresh digest; never accept a client session ID.

Both logout authentication paths use the common lock order in §6: session row → refresh-token rows in stable ID order → recovery/replay rows in stable ID order. For an active session, verify session/token are within policy and, on the refresh fallback, verify the binding digest and `binding_expires_at` before changing state. Revoke the session and all its refresh descendants, invalidate/erase login recovery escrow, clear the stored binding digest, write a sanitized audit event, and commit atomically. Only after commit send cookie-expiration headers for refresh, binding, probe, and CSRF cookies with exactly matching Path/Domain/SameSite scope. The frontend erases its in-memory access JWT.

Origin and CSRF are required on both credential paths on this browser route. Do not treat the custom Authorization header as a reason to ignore the configured browser Origin policy. If both access JWT and refresh credentials are supplied, they must resolve to the same session; otherwise reject without revoking either session.

Logout is idempotent. If the supplied valid credential maps to a session that is already revoked, make no state change, return the same generic success shape, and clear cookies. If no valid credential identifies a session, or an active session's binding proof fails, do not revoke anything; return a generic authentication error with no token/session existence details. The client may clear its local in-memory token, but the server must not claim that an unidentified session was revoked. Do not allow arbitrary session revocation by a supplied `sid`.

The refresh+binding fallback path is what permits logout after `exp` has elapsed while the refresh session remains active. If both access JWT and refresh/binding credentials are unavailable or invalid, the backend cannot safely identify which session to revoke; reauthentication or natural expiry is required.

### JWT revocation policy proposal

- Ordinary API requests: verify JWT locally, no PostgreSQL lookup solely for session status. Accept that already-issued access JWT may remain usable for at most its remaining 5-minute TTL after logout/revoke.
- Refresh, logout, account security changes, and endpoints explicitly requiring immediate revocation: check/lock active session state in PostgreSQL and fail closed if unavailable.
- If product requires immediate invalidation on every API request, add a session-state lookup or a proven shared cache with invalidation. Do not claim local JWT verification provides immediate revoke. A per-instance cache is not sufficient for strict multi-instance revocation.
- Frontend clears its token immediately on logout; this improves UX but is not a server-side security guarantee.

This policy limits routine API DB load while bounding ordinary stale-access exposure to five minutes. Owner confirmation is required for that revocation SLA.

## 12. Rate limiting

Apply separate controls to:

- Telegram login: per trusted client IP and per keyed initData fingerprint/Telegram ID after verification; avoid exposing whether an account exists.
- Refresh: per IP and session/token digest identifier; count invalid and replay attempts without storing raw tokens.
- Logout: moderate per-session/IP limit; ensure throttling does not prevent a legitimate user from revoking a session.
- Public health/JWKS routes: conservative edge-level limits; keep readiness probes operational.
- Malformed/oversized requests: reject early, cap connections/body bytes, and rate-limit repeated failures.

**Selected backend design:** PostgreSQL-backed fixed-window counters are authoritative across backend instances. Migration 0013 creates a separate app_rate_limit schema with owner-managed policy definitions and counter rows. app_api has schema usage and EXECUTE on one atomic consume(policy_key, bucket_hash) function only; it cannot read or directly mutate policies/counters. The function increments with an atomic upsert, clamps the stored count at max_requests + 1, returns allow/remaining/retry-after values, and fails closed if a policy is missing. Raw client identifiers never enter PostgreSQL.

Bucket identifiers are HMAC-SHA-256 digests using an independent 32-byte RATE_LIMIT_HMAC_KEY_BASE64; the HMAC domain includes the policy key and length-delimited identifier. TRUSTED_PROXY_CIDRS defaults to empty. The socket peer is authoritative unless it matches an explicitly configured CIDR. Only then may a single, non-comma-separated X-Forwarded-For value be used. The trusted proxy must overwrite that header; ambiguous chains are rejected rather than guessed. IPv4, IPv6 and IPv4-mapped IPv6 addresses are normalized before hashing.

A bounded cleanup_expired(batch_size) function is owner-only and uses FOR UPDATE SKIP LOCKED; no runtime cleanup privilege is granted. The operational cleanup schedule remains to be configured.

Nginx limit_req may be added as defense in depth, but backend enforcement is mandatory. Do not use a process-local Map as the authoritative multi-instance limiter. Policy thresholds/windows and retention are stored in the owner-managed policy table, not selected by app_api; no production policy values are seeded by migration 0013. All five auth HTTP routes call the PostgreSQL limiter and the HTTP 429/Retry-After contract is implemented; production trusted proxy CIDRs and operational cleanup remain pending.

## 13. Audit logging

**Chosen design: minimal transactional audit rows plus separate operational logs; no transactional outbox.** The outbox/dispatcher would add polling, delivery, deduplication and operational infrastructure that is not currently present or necessary for this scope.

- Insert mandatory durable audit rows in the same PostgreSQL transaction as the associated state change: successful session creation/login, refresh-token reuse with family revocation, and user-initiated logout/session revocation. If the mandatory audit insert fails, roll back the associated security-state transaction rather than committing an unaudited state transition.
- Do not persist every routine refresh rotation by default; it can generate high-volume records. Emit a minimized operational event for a rotation only if operational monitoring requires it. Login failures, initData replay attempts, invalid Origin/CSRF, JWT validation failures, rate-limit events, and startup/configuration failures without an established verified user are written to the existing-style sanitized operational logger, not to the transactional audit table.
- `auth_audit_events` contains only fixed event type/code, event UUID, timestamp, a non-null verified actor user UUID, session UUID when known, outcome, and a correlation ID. No free-form request payload or exception text. Pre-auth events remain operational logs and are not inserted into this table.
- **Administrative revoke is outside the current audit contract and is deferred as a separate future design task.** No administrative actor identity, credential, or authorization channel is defined here. Do not represent an administrator as a fake user, accept an actor ID from request data, or let `app_api` bypass `actor_user_id = app.current_user_id`. Before implementing administrative revoke, define an authenticated administrative principal, verify it server-side, establish a separate least-privilege authorization/context and audit policy, and test that ordinary user requests cannot assert that identity. Until then, the current user-session revoke routes are the only specified revoke operations.
- `app_api` receives column-level `INSERT` only for the allowed audit fields. It receives no `SELECT`, `UPDATE`, `DELETE`, or `FOR UPDATE` access. RLS is enabled and forced; `WITH CHECK` restricts inserts to the verified transaction-local `app.current_user_id`. No broad read policy is needed for runtime.
- The application logger writes operational events to the configured process/deployment log sink; delivery, retention, access control, and any aggregation/deduplication of those operational logs are deployment responsibilities. There is no outbox worker, retry queue, or claim that operational logs are transactionally delivered.
- Transactional audit rows are append-only for `app_api`; retention/purge must use a separately approved administrative maintenance process and must not grant runtime delete privileges. Define retention and restricted operator access before production.

Never record raw initData, Telegram auth hash, Telegram bot token, refresh/access/CSRF tokens, cookie values, recovery secret, Authorization/Cookie headers, full user profile, SQL parameters, DB connection URLs/passwords, private keys, AES keys, decrypted successor values, or raw IP/user-agent unless separately approved and minimized. Avoid untrusted exception messages in logs if they can contain input. Audit correlation IDs must not be credentials.

## 14. Threat model and mitigations

| Threat | Primary mitigation | Residual limitation |
|---|---|---|
| Forged Telegram identity | HMAC verification, freshness check, strict user ID parsing | A stolen valid `initData` remains a bearer credential |
| initData replay | Unique keyed fingerprint, one session per fingerprint, proof-bound short retry escrow | Thief of the complete initial request can race first use |
| Refresh theft/replay | Opaque high-entropy tokens, digest-only DB storage, rotation, row locks, family revoke | A thief holding all browser proofs can act as the client |
| CSRF | Exact Origin allowlist plus session-bound CSRF proof and restrictive cookies | WebView cookie/Origin behavior must be validated |
| Cross-user data access | Transaction-local verified identity plus forced RLS and least privilege | Custom GUC does not withstand arbitrary SQL under `app_api` |
| JWT key compromise | ES256, protected key storage, `kid` rotation, public-only JWKS | Revocation of already issued JWT depends on TTL/session-check policy |
| Secret leakage | No credential logging, generic 5xx, HttpOnly refresh cookie | Browser/device compromise remains out of backend scope |
| Brute force/DoS | Edge/shared rate limit, small request bodies, bounded parsing | Exact capacity thresholds depend on deployment |
| DB role misconfiguration | Existing startup role guard and bootstrap checks | Production must enforce credentials and migration/runtime separation |

## 15. Test requirements

### Unit tests

- Telegram initData: valid HMAC, incorrect hash, empty/oversized input, stale/future auth_date, malformed JSON, top-level ID, numeric boundaries, optional fields.
- Replay/idempotency service: unique fingerprint, matching/mismatching recovery proof, expiry and cleanup, parallel claim behavior at repository boundary.
- JWT: ES256 sign/verify; exact claims/types/UUID formats; invalid alg/kid/signature/issuer/audience; `exp > iat`; `exp - iat <= 300`; maximum future skew and maximum permitted age for `iat`; expiration; JWKS public-only output; planned and emergency key rotation behavior.
- Refresh crypto: generation entropy/format, digest persistence contract, AES-GCM round-trip, wrong AAD/key/tag/nonce and unknown key ID.
- Cookie/HTTP helpers: attributes, parsing, duplicate/malformed cookie handling, Origin normalization/rejection, CSRF binding, body size/content type, security headers.
- Rate limiter key hashing, window transitions, shared counter semantics, and sanitized audit events.

### Integration tests

- Real temporary PostgreSQL, isolated from development/production: migration up/down, constraints, transaction rollback, unique replay race, user bootstrap and session creation.
- RLS: no context means no user rows; A cannot read/insert/update/delete B; `WITH CHECK` prevents assigning another owner; pool connection reused after commit has no leaked identity.
- Bootstrap RLS/grants: absent bootstrap context sees no user row; context populated by the trusted backend only after verifier success can resolve/upsert only the matching Telegram ID; grants expose no user-directory SELECT or unrelated columns. Verify the policy limitation against arbitrary SQL separately.
- Replay bootstrap RLS/grants: as `app_api` before `app.current_user_id` exists, insert a pending replay row only for the transaction-local verified fingerprint with NULL user/session/refresh/escrow links; bind it once after creating the user/session/refresh row; reject cross-user/session/token links, fingerprint or proof-hash changes, and runtime DELETE. Verify rollback removes the entire claim and parallel unique-fingerprint requests cannot observe or leave a partial row.
- Role checks: `app_api` is not owner, has no `BYPASSRLS`, cannot DDL, and cannot access `app_meta`; tables are owned by `app_owner`.
- Runtime SQL privileges: connect as `app_api` (never `app_owner`/superuser) and execute the exact implemented `users INSERT ... ON CONFLICT ... RETURNING` path, including a conflicting Telegram ID; verify column grants, `RETURNING` SELECT privileges and RLS. Execute exact session/refresh/replay `SELECT ... FOR UPDATE` statements followed by updates to only granted columns; prove required SELECT plus at-least-one-column UPDATE privileges suffice and unrelated columns/tables remain denied.
- RLS policy semantics: test `USING` and `WITH CHECK` for inserts, updates, deletes, conflict updates, and RETURNING; test that bootstrap context cannot enumerate users or alter a different Telegram identity.
- CSRF lifecycle: anonymous bootstrap issues cookie+JSON token only for an exact allowlisted Origin; login requires matching cookie and `X-CSRF-Token`; login and recovery return a session-bound token without storing it in escrow; refresh keeps it stable; session-bound re-issuance verifies both cookies and active session/expiry without mutation or refresh; unknown, malformed, duplicate, or absent Origin returns no token/cookie; token is absent from logs, URLs, errors, and non-cookie headers; state-changing calls still require CSRF; logout/revoke/expiry invalidate it; stale CSRF cookies cannot authorize revoked sessions.
- CORS preflight: allowed exact Origin gets only configured methods/headers and conditional credentials; unknown/missing Origin is rejected without wildcard; `OPTIONS` causes no database access, cookie issuance, rate-limit mutation, or application state change.
- Audit atomicity/permissions: mandatory session creation/revoke events commit or roll back with the corresponding transaction; `app_api` can insert only allowed fields and cannot select/update/delete audit rows; operational pre-auth events contain no prohibited secrets.
- InitData recovery freshness: recovery re-verifies signature and current `auth_date`; recovery escrow expires no later than its TTL, freshness deadline, and session expiry; stale initData is rejected even when a replay row/escrow remains.
- Login endpoint: HTTPS deployment assumption documented; error bodies/logs do not reveal initData or tokens; only one session under parallel duplicate requests.
- Refresh: PostgreSQL `SELECT FOR UPDATE` race, one successor, first-use and subsequent binding checks, lost response recovery, replay after retry deadline, family revoke, logout-vs-refresh race, DB failure behavior.
- Recovery concurrency: two matching login-recovery requests serialize and return only the same still-current credential; recovery after refresh/revoke/expiry returns no escrow; parallel refresh/recovery and logout/recovery follow the session → refresh rows → replay rows lock order without deadlock or stale escrow issuance.
- Failure atomicity: rollback after each mutation stage leaves no half-created session/token/replay record and never sends cookies; retry after committed-but-lost login/refresh response follows the corresponding escrow/successor policy.
- Logout: valid access JWT succeeds even if no refresh cookie is present; expired access JWT plus valid refresh digest/binding/CSRF revokes only its own session; missing/mismatched binding does not revoke; arbitrary supplied `sid` is ignored/rejected; already-revoked logout is idempotent. Logout-vs-recovery and logout-vs-refresh races leave the DB session revoked, invalidate refresh/recovery credentials, and reject session-checked requests; ordinary stateless JWT requests may remain valid only until the documented five-minute JWT expiry.
- Cookies/CORS/CSRF: exact allowed/disallowed origins, preflight methods/headers and no-side-effect behavior, credentials headers, missing-Origin policy, CSRF bootstrap/login/recovery/refresh/loss/revoke lifecycle, cookie clearing scope.
- Session state: ordinary JWT remains accepted only within stated TTL policy; high-risk endpoints and refresh fail closed after revoke.

Use the existing Node.js test stack where practical. The current backend `test` script explicitly lists test files, so new suites would need deliberate script integration. Do not treat mocks as proof of PostgreSQL RLS or concurrency behavior.

## 16. Implementation order and dependencies

| Stage | Work | Prerequisites |
|---|---|---|
| 0 | Owner decisions: deployment topology, cookie semantics, replay recovery, refresh reuse policy, revoke SLA, rate-limit placement | None |
| 1 | Enforce production auth config at startup; load and retain validated `AuthKeys` before listening | Stage 0 |
| 2 | Design and review schema, constraints, narrow auth bootstrap, role grants, forced RLS, transaction helper | Stage 0 |
| 3 | Add HTTP body limit, security headers, Origin/CSRF and cookie handling; configure trusted proxy assumptions | Stage 0 |
| 4 | Add Telegram login endpoint/service, idempotency/replay storage, user bootstrap, session issuance | Stages 1–3 |
| 5 | Add JWT auth middleware and JWKS endpoint with required claims and key rotation operations | Stages 1, 3, 4 |
| 6 | Add refresh/logout/session revoke transaction services and concurrency handling | Stages 2, 3, 5 |
| 7 | Add unit/HTTP/PostgreSQL/RLS/concurrency/security tests and operational runbooks | Stages 2–6 |
| 8 | Integrate frontend auth state/API calls; stop using display identity as account authority; plan local-trade migration separately | Stages 4–7 |

Existing stack is sufficient: Node.js `crypto`, native `node:http`, `pg`, `jose`, and `node:test`. PostgreSQL integration tests require a dedicated isolated test database; a local PostgreSQL 16 test container is configured and the full integration suite passes. A shared rate limiter may use the existing PostgreSQL dependency or deployment ingress; do not add a new cache package before confirming need.

### Mermaid: Telegram login

```mermaid
sequenceDiagram
    participant UI as Telegram Mini App
    participant API as DiaryTrader API
    participant DB as PostgreSQL
    UI->>UI: Read initData; create idempotency key and recovery secret
    UI->>API: GET /auth/csrf
    API-->>UI: Anonymous CSRF cookie + token in JSON
    UI->>API: POST /auth/telegram (initData + retry proof + X-CSRF-Token)
    API->>API: Enforce body, Origin, CSRF, rate limit; verifyInitData()
    API->>API: Compute keyed initData fingerprint
    API->>DB: BEGIN; atomically claim unique fingerprint
    alt First use
        API->>DB: Upsert narrowly scoped user; create session + binding digest
        API->>DB: Store refresh digest and escrow encrypted refresh+binding pair
        API->>DB: COMMIT
    else Matching retry within TTL
        API->>DB: Lock session -> initial token -> replay row
        API->>DB: Verify proof; decrypt escrow; require active session/token and no successor
        API->>DB: Verify binding_expires_at; hash escrowed binding and compare current digest
        API->>DB: COMMIT
    else Replay or mismatched proof
        API->>DB: ROLLBACK; emit sanitized operational replay event
        API-->>UI: Generic login retry/re-auth error
    end
    API->>API: Sign short-lived ES256 access JWT
    API-->>UI: Access JWT + refresh/binding cookies + session CSRF cookie/token
```

### Mermaid: refresh rotation

```mermaid
sequenceDiagram
    participant UI as Mini App
    participant API as DiaryTrader API
    participant DB as PostgreSQL
    UI->>API: POST /auth/refresh (refresh + binding cookies + CSRF)
    API->>API: Validate Origin, CSRF and rate limit
    API->>API: Require/hash both cookies before any rotation
    API->>DB: Lookup candidate sid by digest (no lock)
    API->>DB: BEGIN; lock session -> token -> replay rows
    alt Active unused token
        API->>DB: Revalidate active session/token and binding digest
        API->>API: Generate one successor; AES-GCM encrypt successor
        API->>DB: Store successor digest/link; invalidate login escrow
        API->>DB: COMMIT
        API-->>UI: New access JWT + successor/binding/CSRF cookies + same CSRF token
    else Rotated token within 15s and binding digest matches
        API->>API: Decrypt same successor with existing AES-GCM helper
        API->>DB: COMMIT
        API-->>UI: Same successor/binding/CSRF cookies + new access JWT and CSRF token
    else Missing/mismatched binding
        API->>DB: No successor; no session revoke
        API-->>UI: Generic authentication failure
    else Reuse / revoked / expired / decrypt unavailable
        API->>DB: Revoke family when policy requires; COMMIT
        API-->>UI: Generic reauthentication-required response
    end
```

### Mermaid: logout

```mermaid
sequenceDiagram
    participant UI as Mini App
    participant API as DiaryTrader API
    participant DB as PostgreSQL
    alt Valid access JWT
        UI->>API: POST /auth/logout (access JWT + Origin/CSRF)
        API->>API: Verify JWT; derive sid/sub from claims
    else Access JWT expired
        UI->>API: POST /auth/logout (refresh + binding + CSRF)
        API->>API: Derive candidate sid only from refresh digest
    end
    API->>DB: BEGIN; lock session -> token rows -> replay rows
    API->>DB: Verify ownership/binding; revoke session and family
    API->>DB: Clear binding digest, CSRF nonce and recovery escrow; insert audit row; COMMIT
    API-->>UI: Idempotent success + clear all auth cookies
    UI->>UI: Erase in-memory access JWT
```

### Owner decision recorded 2026-12-19

- Deployment topology: owner confirmed that the frontend and API will use one public HTTPS origin, with a reverse proxy routing /api/ to the backend. This selects Scenario 1 in §9.
- Still unresolved: actual hostname, TLS termination and trusted proxy addresses; exact Telegram Web/Mobile/Desktop/WebView support; observed Origin and cookie transport; SameSite selection; missing-Origin exception policy. Do not treat SameSite=Lax as approved merely because the deployment is same-origin.
- Security defaults: keep host-only cookies, omit Domain, retain exact Origin validation and CSRF proof for state-changing requests. No credentialed cross-origin CORS is required for the chosen production topology. Development/preview origins must be documented separately.

## 17. Owner decisions and production facts

The following require explicit confirmation or deployment evidence:

1. **Login idempotency window and recovery escrow:** proposed one session per keyed initData fingerprint, proof-bound retry with short-lived encrypted escrow of the initial refresh+binding pair, invalidated on first refresh/logout/revoke. Confirm retry lifetime and whether encrypted credential escrow is acceptable.
2. **Recovery proof UX:** frontend stores random retry/recovery proof only in `sessionStorage`; if browser context is lost, require fresh Telegram login. Confirm this UX.
3. **Refresh-binding cookie:** require it on every refresh, including first use; set at login, store only digest, keep stable for active session, clear/invalidate on revoke. Confirm cookie availability and reauthentication behavior in supported Telegram WebViews.
4. **Refresh duplicate policy:** proposed 15-second maximum, same session-bound binding cookie; request ID is for correlation/single-flight, not authentication. Outside the window, revoke the one session family. Confirm residual risk and browser coordination strategy.
5. **Refresh theft response:** confirm whether reuse revokes only the affected session (recommended default) or all sessions for that user.
6. **Access revocation SLA:** proposed local JWT validation for ordinary endpoints, with maximum five-minute post-revoke access; database session check for refresh/logout/high-risk operations. Confirm whether any ordinary endpoint requires immediate revocation.
7. **Logout API shape:** one POST /api/v1/auth/logout route accepts a verified access JWT or, when that token is expired/unusable, falls back only to a valid refresh+binding cookie pair. Both paths require exact Origin and CSRF proof.
8. **Deployment topology:** provide production and preview frontend/API origins, reverse proxy/TLS topology, trusted proxy configuration, and whether same-origin proxy is available.
9. **Cookie behavior:** verify supported Telegram clients/WebViews, observed Origin and cookie transport, third-party-cookie behavior, and CSP/frame requirements before choosing SameSite, Domain, and missing-Origin policy.
10. **Rate-limit placement and thresholds:** the authoritative limiter is selected as PostgreSQL-backed shared counters in the backend. The current repository has no configured ingress rate-limit policy, and same-origin reverse-proxy topology alone does not prove that every backend path is centrally protected. Nginx `limit_req` may be added as an outer defense, but it does not replace backend enforcement. Store only keyed hashes of identifiers, isolate limiter storage from user tables/RLS, expose only a narrow atomic counter function to `app_api`, and define bounded cleanup. Initial policies are provisioned by migration 0014: CSRF bootstrap 60/minute/IP; Telegram login 30/5 minutes/IP plus 5/15 minutes/verified Telegram identity; refresh 60/minute/IP plus 10/5 minutes/refresh credential; logout 30/minute/IP plus 10/5 minutes/session; JWKS 120/minute/IP. Counter retention is 24 hours. These are conservative starting values, not measured production capacity limits; monitor legitimate-user impact and tune before launch. The HTTP adapter hashes identifiers before PostgreSQL, resolves client IP only from the socket unless the immediate peer matches an explicitly configured trusted-proxy CIDR, and fails closed on database errors. 429 responses use {"code":"RATE_LIMITED","message":"Too many requests"} with Retry-After in seconds and Cache-Control: no-store. Production trusted-proxy CIDRs and a bounded cleanup schedule remain deployment tasks. Never trust `X-Forwarded-For` unless the immediate peer is in an explicitly configured trusted-proxy range; otherwise use the socket peer address.
11. **RLS bootstrap trust boundary:** narrow column grants and a row-scoped bootstrap RLS policy are the recommended mechanism and were selected for this specification. Before implementation, explicitly accept that transaction-local custom GUC is mutable by arbitrary SQL under `app_api`, or request stronger isolation with its additional role/pool complexity.
12. **Data onboarding:** decide whether existing `localStorage` trades should remain local, be imported after authentication, or be discarded. Current local records use numeric `userId`; they are not a secure server identity mapping.
13. **CSRF contract and key operations:** accept the proposed signed double-submit lifecycle, `X-CSRF-Token` header, anonymous bootstrap and session-bound deterministic re-issuance; define CSRF signing-key provisioning/rotation and the exact missing-Origin policy after Telegram client testing.
14. **Audit operations:** accept fail-closed transactional audit inserts for the listed critical state changes; define retention, authorized operator access and the configured operational-log sink before production.

## Decision summary

| Decision | Proposed value | Status |
|---|---|---|
| Telegram login retry | Unique keyed initData fingerprint; same proof recovers initial refresh+binding pair only while the initial token remains current | Implementation basis accepted 2026-12-19; recovery UX and Telegram WebView compatibility pending |
| Login escrow synchronization | Escrow both initial refresh and binding credentials; invalidate in the same transaction as first rotation, logout, revoke, or expiry cleanup | Implemented and integration-tested; production key provisioning/retention pending |
| Refresh binding | Require matching cookie on every refresh; store digest and enforce binding_expires_at no later than absolute session expiry; clear on revoke | Confirmed 2026-12-19; implemented and integration-tested; WebView compatibility pending |
| Refresh retry window | 15 seconds maximum; binding cookie is required; request ID is correlation only | Confirmed 2026-12-19; implemented and integration-tested |
| Reuse detection | After retry window, revoke only the affected session family; audit safely; no automatic account-wide revoke | Confirmed 2026-12-19; implemented and integration-tested |
| Access token revocation | 5-minute JWT; local verification for ordinary APIs, DB session check for refresh/logout/high-risk paths | Confirmed 2026-12-19; JWT lifetime/claims enforced; middleware wiring pending |
| Logout fallback | Verified access-JWT logout with refresh+binding fallback after access expiry; never accept caller-supplied session ID | Implemented and covered by HTTP route tests; expired-token fallback still requires a dedicated edge-case integration test |
| Deployment topology | Same-origin HTTPS reverse proxy; frontend and API share one public origin | Confirmed 2026-12-19; concrete host/proxy details pending |
| SameSite | Explicitly configured only after Telegram WebView behavior is verified | Pending; AUTH_COOKIE_SAME_SITE is required and has no default |
| RLS bootstrap | Narrow column grants + per-row bootstrap RLS using server-set verified Telegram ID; then transaction-local user context | Confirmed for specification; custom-GUC trust boundary requires acceptance |
| CSRF lifecycle | Anonymous bootstrap; session-bound token on login/recovery; stable across refresh; reissue via safe GET; invalidate on revoke/expiry | Implemented and exercised through HTTP/PostgreSQL integration; WebView compatibility and production key provisioning pending |
| Audit logging | Minimal critical audit rows in the state transaction plus sanitized operational logs; no outbox | Proposed; retention and operator access require confirmation |
| Rate limiting | PostgreSQL-backed shared counters; endpoint-specific IP and credential/identity policies; standard 429 + Retry-After | Initial policy values provisioned in migration 0014; production proxy CIDRs and cleanup schedule pending |

### Owner decision recorded 2026-12-19 - rate limiting

- The backend will use PostgreSQL-backed shared counters as the authoritative rate limiter. This avoids dependence on an unverified proxy configuration and works across multiple backend instances.
- Nginx `limit_req` is an optional outer layer only; backend enforcement remains mandatory even if ingress limits are later added. Do not use a process-local Map as the authoritative limiter.
- Limiter state must be separate from user-owned tables and must not rely on user RLS. `app_api` should receive only the narrow operation needed to atomically consume a bucket; raw IPs, tokens, initData and session credentials must not be stored.
- Client identifiers must be keyed hashes with a dedicated rate-limit key. Forwarded client IP is trusted only when the immediate socket peer matches an explicitly configured trusted-proxy CIDR; otherwise use the socket peer address.
- Migration 0014 provisions initial policies (24-hour counter retention): CSRF 60/min/IP; login 30/5min/IP and 5/15min/verified Telegram identity; refresh 60/min/IP and 10/5min/refresh credential; logout 30/min/IP and 10/5min/session; JWKS 120/min/IP. These are conservative starting values and require operational monitoring/tuning before public launch.
- HTTP adapter rateLimitHttp.ts resolves socket/proxy address, hashes identifiers with the dedicated key, and calls the shared PostgreSQL function. Database errors fail closed. 429 response contract: {"code":"RATE_LIMITED","message":"Too many requests"}, Retry-After: <seconds>, and Cache-Control: no-store.
- Actual production trusted-proxy CIDRs and cleanup scheduling remain unset. All wired auth routes call the PostgreSQL-backed adapter; production authentication is not active until deployment prerequisites are completed.

## 18. Implementation status (2026-12-19)

### Implemented locally

- Migrations 0010-0014 are applied after 0001-0009. Migration 0010 adds sessions, refresh_tokens, auth_initdata_replays and append-only auth_audit_events with ENABLE + FORCE RLS and narrow app_api grants.
- Migration 0011 adds explicit maintenance RLS policies for app_owner only. app_owner remains NOBYPASSRLS; app_api receives no maintenance policy.
- Migration 0012 adds three narrow app_owner-owned SECURITY DEFINER lookup functions: access JWT user/session identity, refresh-token plus binding-cookie identity, and login-recovery proof identity. PUBLIC EXECUTE is revoked and app_api receives exact EXECUTE grants only.
- Backend modules implement keyed initData fingerprints, independent 256-bit refresh-binding values, AES-256-GCM login recovery escrow for both initial cookies, anonymous and session-bound signed CSRF tokens, identity-context wrappers, session creation, refresh rotation, bounded retry recovery, session-family replay revocation and logout.
- HTTP boundary helpers implement exact Origin allowlisting, duplicate-header/cookie rejection, strict flat JSON parsing, host-only cookies without Domain, explicit SameSite, HttpOnly refresh/binding cookies and a readable CSRF cookie.
- Access JWT remains ES256, five minutes maximum, and is intended for frontend memory only.
- Local PostgreSQL integration tests cover initial login claim, lost-response recovery, first refresh, same-successor retry, replay after the retry window, family revocation, logout and tenant isolation.
- Migration 0013 creates the isolated app_rate_limit schema, owner-managed policy registry, shared fixed-window counters, one atomic app_api consumption function and bounded owner-only cleanup. Migration 0015 explicitly rejects NULL cleanup batch sizes. No raw client identifiers or user-owned RLS tables are involved.
- backend/src/auth/rateLimiter.ts implements policy-scoped HMAC bucket identifiers and the narrow PostgreSQL call. backend/src/lib/clientAddress.ts validates IPv4/IPv6 CIDRs, normalizes IP addresses and ignores forwarded headers unless the immediate peer is trusted.
- Authentication configuration now requires a separate 32-byte rate-limit HMAC key whenever the auth configuration is enabled. Trusted proxy CIDRs are validated and default to an empty list.

### Deployment activation pending

- Auth HTTP routes are wired into the production router when validated auth configuration and loaded key material are present. The routes implement CSRF bootstrap, Telegram login/recovery, refresh rotation, access-token or refresh-cookie logout, and public JWKS. They are not active when authentication configuration is absent; the current local runtime has not been provisioned with production auth secrets.
- No production Telegram bot token or persistent auth secrets have been provisioned. Do not paste secrets into chat; configure them locally through approved secret storage.
- AUTH_COOKIE_SAME_SITE is an explicit required setting with no default. Do not choose it until cookie and Origin behavior is tested in supported Telegram WebViews.
- Migrations 0013-0014 are applied to the local development database. Migration 0014 provisions eight initial auth policies with 24-hour counter retention. The database concurrency/privilege integration tests and HTTP route integration test were run against the dedicated isolated PostgreSQL 16 database; the complete suite passed with no skipped tests.
- backend/src/http/rateLimitHttp.ts provides IP and identity/credential enforcement adapters; rateLimitPolicies.ts centralizes policy keys. All wired auth routes invoke the applicable PostgreSQL-backed IP and identity/credential policies before expensive or state-changing work. The error handler emits the standard 429 JSON body, Retry-After and Cache-Control: no-store. Unit tests cover socket-peer trust, trusted proxy forwarding, ambiguous headers, fail-closed DB behavior and 429 headers.
- Auth route handlers invoke the PostgreSQL-backed adapter. Actual production proxy CIDRs and cleanup scheduling remain pending; route activation still requires the deployment prerequisites above.
- Missing-Origin remains rejected by default. Any Telegram client exception requires evidence and a narrowly scoped compatibility test.
- The local database is non-production. No business tables or permanent tenant policies have been created.


### HTTP auth route wiring (2026-12-19)

- GET /api/v1/auth/csrf enforces exact Origin and the CSRF/IP policy. With no refresh/binding cookies it issues an anonymous signed double-submit token. With a complete active refresh/binding pair it re-derives the existing session CSRF token from the session nonce and reissues the readable CSRF cookie without replacing the active session proof. A partial refresh-cookie pair is rejected and does not overwrite the CSRF cookie.
- POST /api/v1/auth/telegram enforces exact Origin, IP and verified Telegram identity limits; accepts only the strict flat JSON fields initData, idempotencyKey, and recoverySecret; verifies Telegram initData; claims/recovers the keyed fingerprint through the existing transaction-bound identity flow; and returns a five-minute ES256 access token plus host-only refresh, binding and CSRF cookies.
- Login's first-use path requires a valid anonymous CSRF pair. The proof-bound lost-response recovery path accepts either the original anonymous proof or the already-issued session-bound proof, matching the response-loss cases.
- POST /api/v1/auth/refresh requires both independent HttpOnly refresh/binding cookies and the session CSRF double-submit pair, applies IP and credential policies, rotates/retries through the existing session service, and returns a fresh access token and cookies.
- POST /api/v1/auth/logout supports either a verified Bearer access token or the refresh+binding cookie fallback. If the access JWT is expired or otherwise unusable, the route may fall back only when both independent refresh/binding cookies are present and valid. It derives the session identity from the trusted lookup path, applies IP and session policies, verifies CSRF, revokes only that session family, and clears auth cookies.
- GET /api/v1/auth/jwks returns only configured public JWKs and applies the JWKS/IP policy.
- Cache-Control: no-store, Pragma: no-cache, and Vary: Origin are set for auth route responses. Exact Origin allowlisting remains mandatory on CSRF bootstrap and state-changing routes.
- Added HTTP unit tests for anonymous CSRF bootstrap, public-only JWKS output, rejected Origin, incomplete refresh-cookie handling, and invalid Bearer token handling. Added backend/tests/authRoutes.integration.test.ts, which starts the real HTTP server against PostgreSQL and exercises CSRF bootstrap, Telegram login, lost-response recovery, session-aware CSRF reissue, refresh rotation, JWKS, cookie attributes, Bearer logout, and refresh+binding fallback logout.
- Verification with the isolated PostgreSQL 16 database enabled: npm run typecheck, npm run lint, npm test, and npm run build all pass. Full suite: 192 passed, 0 failed, 0 skipped. The new HTTP integration test verifies all five mounted routes and database-backed session state.
- No production secret or existing development database/volume was changed. A separate local test container diarytrader-auth-test-db on host port 5433 and volume diarytrader-auth-test-db-data were created; migrations 0001-0014 are applied there. Test-created users, sessions, refresh rows, replay/audit records, rate-limit counters, and RLS keys were cleaned up and verified absent.
- Remaining launch blockers: provision persistent Telegram/auth keys locally through approved secret storage; choose and validate AUTH_COOKIE_SAME_SITE against supported Telegram clients; configure production trusted proxy CIDRs; add and schedule bounded rate-counter cleanup; and add dedicated concurrent HTTP refresh/replay tests before enabling auth for users.


## 19. Isolated PostgreSQL HTTP integration verification (2026-12-19)

- PostgreSQL security tests are opt-in. Set RUN_POSTGRES_SECURITY_TESTS=1, TEST_DATABASE_URL to a dedicated database login as app_api, and TEST_MIGRATIONS_DATABASE_URL to the same test database login as app_owner. The two URLs must be different roles and must never point to a development or production database.
- The isolated database must be PostgreSQL 16 with the restricted app_owner and app_api roles, the same database/schema grants as backend/db/bootstrap, and migrations 0001-0014 applied through the normal migration runner. Do not reuse the db_data volume from backend/docker-compose.yml.
- backend/tests/authRoutes.integration.test.ts starts the actual native HTTP server on an ephemeral loopback port and uses a real PostgreSQL runtime pool. It tests anonymous CSRF bootstrap, signed Telegram initData login, proof-bound lost-response recovery, re-issuing the session CSRF token without replacing refresh credentials, refresh rotation, public-only JWKS, cookie attributes, and both Bearer and refresh+binding logout paths with persisted session-family revocation.
- The integration test removes its generated user, session, refresh-token, replay, audit, rate-limit, and RLS-key records in finally. The isolated database should remain free of test data after the suite.
- Run npm test from backend with the three environment variables above to execute both unit and PostgreSQL integration tests. Without them, the PostgreSQL integration tests are reported as skipped by design.
- Verified locally using a dedicated PostgreSQL 16 container diarytrader-auth-test-db on 127.0.0.1:5433, with a separate Docker volume diarytrader-auth-test-db-data. All 14 migrations are applied. Post-test verification found 0 users, sessions, refresh tokens, replay rows, audit rows, rate-limit counters, or RLS context keys.
- Full verification result: 192 tests passed, 0 failed, 0 skipped; typecheck, lint, and build passed. Existing development backend/database containers remained healthy and the original diarytrader-dev_db_data volume remained present and untouched.
- This verifies the current HTTP/session flow against PostgreSQL in a controlled local environment. It does not establish Telegram WebView compatibility, production secret provisioning, production proxy trust, concurrent HTTP refresh/replay behavior, or production readiness.


## 20. Concurrent HTTP refresh and replay verification (2026-12-19)

- Extended backend/tests/authRoutes.integration.test.ts with two simultaneous HTTP refresh requests using the same original refresh token, binding cookie and session CSRF proof.
- Both concurrent requests must return HTTP 200. Exactly one response performs the rotation (rotated: true); the other is served by the bounded retry path (rotated: false). Both responses must set the exact same successor refresh token and preserve the same binding cookie. This verifies that simultaneous browser requests do not create divergent refresh-token branches.
- Added an HTTP replay-after-window scenario. The test performs a normal refresh, advances both rotated_at and retry_until on the predecessor row in the isolated database while preserving the database time-order constraint, then presents the predecessor again through the actual HTTP route.
- The replay request must return HTTP 401 and atomically revoke only that session family. The test verifies that the session is marked revoked and its refresh-binding digest and CSRF nonce are cleared.
- Retained separate coverage for fallback logout with an unusable Bearer token and valid refresh+binding cookies by creating an independent third test session.
- Full PostgreSQL-enabled backend suite: 192 passed, 0 failed, 0 skipped. The suite used temporary login roles that explicitly SET ROLE to app_api and app_owner; the temporary roles were dropped afterward.
- Post-test cleanup verification on the isolated PostgreSQL 16 database found zero users, sessions, refresh tokens, replay rows, audit events, rate-limit counters, or RLS context keys. The temporary test roles were absent.
- npm run typecheck, npm run lint, and npm run build passed. git diff --check passed.
- The existing development backend and database containers remained healthy; /health and /ready both returned HTTP 200. The development database volume diarytrader-dev_db_data and isolated test volume diarytrader-auth-test-db-data were preserved. No migrations or secrets were changed, and the running Docker backend was not rebuilt or restarted.


## 21. Bounded rate-limit counter cleanup (2026-12-19)

- Migration 0013_shared_rate_limiter already defines app_rate_limit.cleanup_expired(batch_size). Migration 0015_harden_rate_limit_cleanup hardens it to reject NULL, values below 1 and values above 10,000. The function remains SECURITY INVOKER, has a fixed search_path, and is executable by app_owner only; PUBLIC and app_api are explicitly revoked.
- Cleanup selects only rows with expires_at <= clock_timestamp(), orders by expiry, limits each batch, and uses FOR UPDATE SKIP LOCKED. Concurrent maintenance invocations do not wait on rows already locked by another transaction. Each function call is one statement/transaction, so completed batches commit independently.
- Added backend/src/db/cleanupRateLimits.ts and scripts db:cleanup:rate-limits / db:cleanup:rate-limits:dist. The operator command requires MIGRATIONS_DATABASE_URL, verifies current_user = app_owner, and never uses the runtime DATABASE_URL. It logs only aggregate deletion counts and does not print connection errors or credentials.
- Defaults: batch size 1,000; at most 10 batches per invocation (10,000 rows). Optional RATE_LIMIT_CLEANUP_BATCH_SIZE is bounded to 1..10,000; RATE_LIMIT_CLEANUP_MAX_BATCHES is bounded to 1..100. The command stops when a batch deletes fewer rows than requested. A limit_reached=true result means the configured batch cap was exhausted and another scheduled run may be needed.
- The backend runtime container must not receive MIGRATIONS_DATABASE_URL. The app_api role cannot inspect or delete counters and cannot execute the cleanup function. The operator command is not wired into backend startup.
- PostgreSQL integration tests verify: app_api cannot execute cleanup; NULL and oversized batches are rejected; a locked expired row is skipped while two unlocked expired rows are deleted; a future-expiry row remains; a later batch deletes the skipped row after its lock is released.
- CLI smoke test on the isolated PostgreSQL 16 database verified a 2-row batch cap, multiple-batch draining, preservation of a future-expiry row, and rejection of an app_api connection.
- PostgreSQL-enabled backend suite: 194 passed, 0 failed, 0 skipped. Typecheck, lint and build passed.
- No scheduler or production cleanup task has been installed. Before unattended production scheduling, provision a dedicated least-privilege maintenance login/role rather than distributing the broad app_owner migration credential. Until then, this command is operator-only and must run outside the API container with the owner credential supplied through a protected secret store.
- Only the isolated PostgreSQL 16 test database received migration 0015. The development database and Docker backend were not migrated, rebuilt or restarted.


## 22. Frontend Telegram auth and product-event integration (2026-12-19)

- Added src/auth/api.ts and src/auth/AuthProvider.tsx. The provider reads raw Telegram.WebApp.initData and sends it to the backend. initDataUnsafe.user remains display-only and is never used as proof of identity.
- On startup the client bootstraps CSRF, attempts refresh using the browser's HttpOnly refresh and binding cookies, and falls back to Telegram login only when refresh reports unauthenticated. The login idempotency key and recovery secret are generated from 32 CSPRNG bytes each. A network/5xx retry reuses the same proof and exact request body.
- Access JWTs are kept in React-provider memory only. They are not written to localStorage, sessionStorage, URLs, or logs. Refresh and binding values remain HttpOnly cookies. The CSRF value is returned by auth endpoints, also stored in the readable CSRF cookie, and sent in the X-CSRF-Token header.
- Login and refresh responses now include the session CSRF token. This is required because the anonymous CSRF proof used for first login is replaced by a session-bound proof when the server creates the session.
- The CSRF cookie has Path=/api/v1 so the browser sends it to both /api/v1/auth/* and /api/v1/analytics/events. Refresh and binding cookies retain the narrower Path=/api/v1/auth. Logout expires each cookie using its matching path.
- POST /api/v1/auth/csrf is supported for browser bootstrap so the browser reliably supplies an Origin header. The existing GET endpoint remains available. A complete but expired/revoked refresh-cookie pair is cleared and receives a new anonymous CSRF proof; a partial pair remains rejected.
- Vite proxies /api/* to the local backend on port 3001. Browser requests remain same-origin, preserving exact Origin validation and cookie behavior. Production deployment must likewise expose the API under the frontend origin or provide an independently reviewed CORS/cookie design.
- After successful Telegram authentication the client emits app_opened once per app launch and section_viewed once per actual BottomNav transition. Each logical event gets one UUID v4 reused on retry. Analytics failures do not block journal interaction. The local DEV_FALLBACK_USER mode is available only in Vite development and emits no product events; production builds reject launches outside Telegram.
- Same-tab refresh requests are single-flight. If another WebView completes first login during bootstrap, the client re-reads CSRF and attempts to refresh the shared browser session before reporting an error. A verified Web Locks cross-tab mutex is not implemented yet; simultaneous operations across multiple Telegram WebViews can still cause reauthentication or availability issues and remain a follow-up hardening task.
- The frontend trade journal still uses localStorage. This work does not implement server-side trade CRUD or cross-device synchronization.
- The local backend remains without provisioned auth secrets, and auth routes are therefore not active in the current development runtime. Do not treat this client integration as production activation. Before enabling Telegram login, provision secrets through approved local secret storage, verify the allowed Origin, and validate AUTH_COOKIE_SAME_SITE in supported Telegram WebViews.
- Verification: frontend typecheck/build; backend typecheck/lint; full PostgreSQL-enabled backend suite. The suite passed 198 tests with 0 failures; one dedicated-maintenance-login test remained skipped because its separate maintenance credential was not provisioned. The isolated test database was cleaned after execution. No development DB migration, Docker restart, volume reset, or production secret change was performed.
