# PostgreSQL grants and RLS security design

Date: 2026-12-19  
Repository: Reborneded/DiaryTrader, branch main  
Audited source revision: f747ec6 (Telegram initData hardening)  
Scope: read-only audit of the local PostgreSQL 16 development database and design proposal. No database or application-source changes were made.

## Verified database state

- Migration history contains 0001_init, 0002_app_schema, 0003_commit_probe and 0004_remove_commit_probe.
- The temporary app.commit_probe table is absent.
- app and app_meta schemas are owned by app_owner.
- app_meta.schema_migrations is owned by app_owner; app_api has no access to app_meta.
- There are no business tables and no application functions yet. Consequently, no business-table RLS policies exist yet.
- app_api and app_owner are LOGIN roles with NOSUPERUSER, NOBYPASSRLS, NOCREATEDB and NOCREATEROLE. Neither role is a member of another role; app_api is not a member of app_owner.
- app_api has USAGE but not CREATE on app; it has no USAGE or CREATE on app_meta; it has no CREATE on public or on the database.
- app_api has CONNECT and effective TEMP on the database. TEMP comes from the database ACL granted to PUBLIC, not from a direct app_api grant.
- app_owner's schema-specific default privileges in app grant app_api SELECT/INSERT/UPDATE/DELETE on every future table and USAGE/SELECT on every future sequence. These ACL entries are present in pg_default_acl.
- pgcrypto 1.3 is available on the server but is not installed.
- The only non-system relation found is app_meta.schema_migrations. No non-system functions were found.

## Confirmed issue

Migration 0002 grants blanket DML rights to app_api on all future tables and sequence rights on all future sequences created by app_owner in app. This is not least privilege. It pre-authorizes every future object before its data sensitivity and required operations are known.

## Recommended privilege model

1. Remove the schema-specific default table and sequence grants from app_owner using a forward migration. Do not edit an already-applied migration in place.
2. Keep app_api as the only runtime login. It must own no tables, schemas, sequences or security-definer functions; it must not be a member of app_owner or any privileged role and must retain NOBYPASSRLS.
3. Grant app_api USAGE on app, but grant table privileges explicitly per object in the migration that creates that object. Grant only the operations and columns the API actually needs. Avoid DELETE where soft-delete or a dedicated deletion workflow is intended.
4. Prefer UUID keys and avoid sequences where practical. If a sequence is required, grant USAGE only on that exact sequence.
5. Every tenant-owned table must have ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY. Policies must cover both USING and WITH CHECK. app_owner remains the table owner but is not a superuser or BYPASSRLS role; FORCE is required so ordinary owner queries do not silently bypass policies.
6. Use tenant-scoped unique constraints and composite foreign keys where needed, so constraints do not accidentally create cross-tenant references or unnecessary existence oracles.
7. Views exposed to app_api must use security_invoker semantics where supported. Do not expose materialized views containing tenant data without an explicit isolation design.
8. Keep app_meta inaccessible to app_api. Keep private security objects in a separate app_private schema inaccessible to app_api.

## RLS identity context: proposed design, not implemented

Do not use a raw caller-settable custom GUC as the trusted identity source. app_api can call set_config() itself, so a policy that trusts current_setting('app.user_id') can be spoofed by arbitrary SQL executed as app_api.

Preferred design: a short-lived HMAC-signed identity assertion bound to the current PostgreSQL transaction, with the verified context stored in a private table rather than in a GUC.

Proposed flow:
1. Backend authenticates the request using verified Telegram initData or a validated server-side JWT. The Telegram user ID must come from this trusted authentication result, never from request JSON or a client-supplied user_id.
2. Backend checks out one PoolClient and begins an explicit transaction. All statements for that request, including context setup and business queries, must use this same client.
3. Backend obtains pg_current_xact_id() on that connection.
4. Backend signs a canonical, versioned payload containing the Telegram user ID, transaction ID, short expiry, audience/purpose and unique request ID. The signing key is shared only between the trusted backend and the database security function; app_api cannot read the database copy.
5. A narrowly scoped SECURITY DEFINER function owned by app_owner verifies the HMAC, verifies that the supplied transaction ID equals pg_current_xact_id(), enforces a short expiry and inserts one context row keyed by pg_backend_pid() plus transaction ID. A unique constraint prevents a second context from being installed in the same transaction. The function must fail closed.
6. A separate SECURITY DEFINER getter returns the Telegram user ID only for the current backend PID and current transaction ID. RLS policies call this getter. No GUC is trusted or required.
7. Context rows are private to app_private. app_api receives EXECUTE on only the exact setter/getter functions, never direct table or key access. Expired context rows are cleaned up safely.

This binds a signature to one transaction: a signature from another transaction is invalid, and a second context cannot replace the first. A stolen assertion within the same transaction can identify only the user for whom it was signed. This does not protect against compromise of the backend signing key, app_owner migration credentials, or the database administrator; those remain trusted security boundaries.

Function hardening requirements:
- SECURITY DEFINER functions must have a fixed safe search_path, with pg_temp last (or otherwise explicitly neutralized), schema-qualified object references, no unsafe dynamic SQL and no caller-controlled object names.
- Revoke EXECUTE from PUBLIC and grant only the exact required functions to app_api.
- Keep the signing key in app_private, not in app, app_meta, source control, or DATABASE_URL.
- Use pgcrypto HMAC verification only after validating fixed input lengths and canonical field formats. Review constant-time signature comparison and generic failure behavior before implementation.
- Plan key rotation and ensure the runtime backend receives only the signing key it needs, not migration credentials.
- Install pgcrypto only after validating the extension installation/ownership plan. It is available but currently not installed.

## Database-level TEMP privilege

The current database ACL grants TEMP to PUBLIC, so app_api inherits it. PostgreSQL does not provide a deny ACL that selectively overrides this inherited grant. If TEMP must be removed from app_api, the database-level PUBLIC grant must be reconsidered; that affects every role on this database. No ACL was changed during this audit. Fixed search_path and qualified names are required for security-definer functions regardless.

## Required security tests before business tables

- No context: RLS returns no tenant rows and rejects tenant writes.
- User A cannot read, update, delete or create rows for user B.
- Forged, malformed, tampered, expired and wrong-audience signatures are rejected.
- A signature bound to another transaction is rejected.
- A second identity cannot be installed in the same transaction.
- A context from a committed or rolled-back transaction never leaks when a pooled connection is reused.
- Changing arbitrary GUC values does not change the RLS identity.
- app_api cannot read app_private, app_meta, signing keys or context rows.
- app_api cannot SET ROLE app_owner, create permanent objects, own tenant tables or bypass RLS.
- FORCE ROW LEVEL SECURITY is present on every tenant-owned table.
- Tests cover tenant-scoped unique constraints, composite foreign keys, views and any security-definer function exposed to the runtime.

## Next implementation order

1. Add a forward migration removing the broad default privileges; add migration tests proving newly created tables/sequences receive no automatic app_api grants.
2. Decide whether to remove database TEMP from PUBLIC after evaluating local tooling and role needs.
3. Implement and adversarially test the private transaction-context functions and HMAC verification. Do not trust a raw GUC.
4. Only after the context mechanism and tests pass, design business tables and their per-table grants/RLS policies.
5. Wire the context setter only from the trusted authentication middleware once the HTTP authentication flow is implemented. The current audited backend still lacks the production auth/trade route wiring.

No business tables were created and no database data, migrations, roles, ACLs, Docker volumes or containers were modified by this audit.
