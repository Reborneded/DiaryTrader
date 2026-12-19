# DiaryTrader production deployment (draft)

Target: `https://dt.reborned.ru` on the existing Finnish VPS.

This deployment is deliberately isolated from Reborned/Remnawave:
- Docker project name: `diarytrader`
- Docker network: `diarytrader_internal` (created on the VPS as a dedicated internal bridge, subnet `172.31.0.0/24`, gateway `172.31.0.1`; Compose ownership labels match project `diarytrader`).
- PostgreSQL volume: `diarytrader_postgres_data`
- No published container ports. Host Nginx connects directly to fixed container
  addresses on the isolated bridge: API 172.31.0.10:3001, frontend
  172.31.0.11:8080, private MinIO 172.31.0.12:9000.
- No public database port and no additional UFW rule.
- Do not use the Remnawave PostgreSQL instance, Redis/Valkey, network, volumes,
  containers, or Compose project.

## Status

This is a deployment template, not an instruction to deploy immediately.
Do not start services until host resources, port availability, certificate,
Nginx configuration, database bootstrap values, Telegram secrets, and cookie
behavior have been checked. Never run `docker compose down -v`.

## Files

- `docker-compose.production.yml`: isolated production services.
- `Dockerfile.frontend`: production Vite build and static Nginx image.
- `backend/Dockerfile`: backend build/runtime image.
- `deploy/frontend-nginx.conf`: SPA fallback inside frontend container.
- `deploy/nginx-dt-acme.conf.example`: temporary HTTP-only ACME challenge site.
- `deploy/nginx-dt.reborned.ru.conf.example`: final host Nginx TLS template.
- `.env.production.example`: restricted backend API environment template.
- `.env.migrations.example`: one-shot migration environment template.
- `.env.rls-key.example`: one-shot RLS key provisioning template.
- `.env.maintenance.example`: optional cleanup-job environment template.
- `.env.minio-root.example`: private MinIO root credentials, used only by MinIO and its one-shot provisioner.
- `.env.minio-app.example`: bucket-scoped MinIO application credentials, used by backend and provisioner.
- `deploy/minio/trades-policy.json`: least-privilege bucket policy for trade screenshots.

## Required local secret files on VPS

Create these files in the deployment root. Do not commit them:

1. `.env` - contains only `POSTGRES_ADMIN_PASSWORD`.
2. `.env.bootstrap` - based on `.env.bootstrap.example`, with
   `ADMIN_DATABASE_URL`, `APP_OWNER_PASSWORD`, `APP_API_PASSWORD`, and
   `APP_MAINTENANCE_PASSWORD`.
3. `.env.production` - based on `.env.production.example`; contains only the
   `app_api` runtime URL and authentication configuration. Never put owner or
   maintenance credentials in this file.
4. `.env.migrations` - based on `.env.migrations.example`; contains only the
   `app_owner` migration URL. The migration process has a dedicated minimal
   configuration loader and does not receive `app_api` credentials. This file
   is mounted only into the one-shot `migrate` service.
5. `.env.rls-key` - based on `.env.rls-key.example`; contains only the
   `app_owner` URL and the RLS context key ID/material. The key must match
   `.env.production` exactly. Mount it only into the one-shot
   `provision-rls-key` service after migrations.
6. `.env.maintenance` - optional, based on `.env.maintenance.example`; create
   only when cleanup jobs are enabled. Mount it only into a dedicated
   one-shot maintenance process, never into the backend API or migration job.
7. `.env.minio-root` - based on `.env.minio-root.example`; contains only the
   MinIO root username and password. It is mounted only into MinIO and the
   one-shot bucket/user provisioner, never into the backend API.
8. `.env.minio-app` - based on `.env.minio-app.example`; contains a separate
   random application access key (3–20 characters) and secret (8–40 characters).
   It is mounted into the backend and provisioner. The key is restricted to
   the private screenshots bucket.

Set permissions to owner-only (`chmod 600`). Use URL-safe hexadecimal
passwords for PostgreSQL role passwords so the connection URLs need no
percent-encoding. Generate every cryptographic key independently. Never reuse
one key for multiple purposes. Do not paste secrets into chat or GitHub.

The PostgreSQL administrator password in `.env` must match the password
embedded in `ADMIN_DATABASE_URL` in `.env.bootstrap`. The app role passwords
must match the corresponding URLs in `.env.production`, `.env.migrations`,
`.env.rls-key`, and (when enabled) `.env.maintenance`. The API container must
receive only `app_api` credentials.

## First deployment sequence (operator-reviewed)

1. Verify Docker capacity and current resource usage. Confirm that fixed
   addresses 172.31.0.10 and 172.31.0.11 are unused on the dedicated bridge.
   Verify that no existing Reborned container or network will be changed.
2. Copy the repository to a dedicated path such as `/opt/diarytrader` and
   select this deployment branch. Keep the existing Reborned deployment
   directory separate.
3. In the deployment root, create `.env` with a fresh admin password and
   owner-only permissions:
   `umask 077 && printf 'POSTGRES_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" > .env && chmod 600 .env`
   Then create `.env.bootstrap`, `.env.production`, `.env.migrations`,
   `.env.rls-key`, `.env.minio-root`, and `.env.minio-app` from their templates.
   Create `.env.maintenance` only when cleanup jobs are enabled. Do not start
   the production stack while required placeholders remain.
4. Review the backend bootstrap SQL and the `db-bootstrap` profile. The
   bootstrap script creates only DiaryTrader application roles in the
   dedicated DiaryTrader database. Build its utility image:
   `docker compose -f docker-compose.production.yml build db-bootstrap`
5. Start only the database:
   `docker compose -f docker-compose.production.yml up -d db`
6. After confirming the database is healthy, run the one-time role bootstrap:
   `docker compose -f docker-compose.production.yml --profile bootstrap run --rm db-bootstrap`
7. Build the backend image and apply migrations with the migration-only
   `app_owner` connection before starting the API service:
   `docker compose -f docker-compose.production.yml build backend`
   `docker compose -f docker-compose.production.yml --profile migrate run --rm migrate`
   The one-shot `migrate` service receives only `.env.migrations` with the
   `app_owner` URL. The long-running `backend` service never receives these
   credentials.
8. Provision the private RLS key before starting the API:
   `docker compose -f docker-compose.production.yml --profile rls-key run --rm provision-rls-key`
   This one-shot service receives `.env.rls-key`, verifies the database role,
   inserts the key into `app_private.rls_context_keys`, and refuses to replace
   existing key material. The key ID and value must exactly match
   `.env.production`.
9. Start backend and frontend:
   `docker compose -f docker-compose.production.yml up -d backend frontend`
10. Check health and logs without printing environment variables:
   `docker compose -f docker-compose.production.yml ps`
   `docker compose -f docker-compose.production.yml logs --tail=100 backend`
11. Issue the dedicated certificate without touching existing sites: create
    `/var/www/certbot`, install the temporary `deploy/nginx-dt-acme.conf.example`
    as a separate `dt.reborned.ru` site, run `nginx -t`, and reload Nginx.
    Then run `certbot certonly --webroot -w /var/www/certbot -d dt.reborned.ru`.
    Verify the new lineage and renewal parameters. The certificate for
    `dt.reborned.ru` has been issued and `certbot renew --cert-name dt.reborned.ru
    --dry-run` succeeded; the existing `certbot.timer` is active. The temporary
    HTTP-only ACME site is intentionally still installed because frontend and
    backend are not yet running at their fixed bridge addresses.
    Replace only this temporary site with
    `deploy/nginx-dt.reborned.ru.conf.example` after both services pass health
    checks; run `nginx -t` and reload Nginx. Never replace or edit existing
    Reborned site files.

## Important items requiring validation before production

- The backend readiness endpoint is confirmed by the existing health test as
  `GET /ready`; the Compose healthcheck uses this route so frontend startup
  waits for a successful database ping.
- The bootstrap service uses a dedicated utility image with PostgreSQL client
  installed at build time, so the private Docker network does not need outbound
  access. Still review the bootstrap SQL and test the first run before production.
- The dedicated Docker bridge is pinned to `172.31.0.0/24` with gateway
  `172.31.0.1`; it has been created on the VPS and verified as `internal: true`,
  with Compose ownership labels for project `diarytrader`. It currently has no
  attached containers.
- The internal Docker bridge does not publish container ports to the host,
  even when a ports binding is restricted to loopback. A disposable probe
  confirmed that the host can connect directly to a container IP on this
  bridge; the container observed the host-side peer as 172.31.0.1. Production
  backend and frontend therefore use fixed bridge IPs, with no published ports.
- A disposable Node probe assigned the planned backend IP 172.31.0.10 and
  received socket peer 172.31.0.1 from the host. TRUSTED_PROXY_CIDRS is set
  to that exact /32. Verify the peer again on the first real backend request;
  if it differs, replace the CIDR with the observed address. The Nginx
  template overwrites X-Forwarded-For with one client IP.
- The dedicated Let's Encrypt certificate for `dt.reborned.ru` is installed
  and its renewal dry-run succeeded. The HTTP-only ACME vhost remains active
  until both production app services are listening; HTTPS proxy activation is
  deliberately deferred to avoid returning 502 responses before deployment.
- The frontend runs a signed, short-lived HttpOnly cookie round-trip probe
  before Telegram login. Same-origin cookie round-trips passed on desktop and
  Telegram iOS Mini App WebView for Lax, Strict, and None; Secure.
  AUTH_COOKIE_SAME_SITE=Lax is selected. Android WebView has not been tested.
- After migrations, run the one-shot `provision-rls-key` profile. It inserts
  the exact RLS context key configured in `.env.production` into
  `app_private.rls_context_keys` under the `app_owner` role. The API must not
  receive production traffic until this step succeeds.
- Migration `0018_trade_journal` creates the per-user trade table with forced
  RLS. The backend exposes authenticated list/create/read/update/delete routes;
  the frontend uses them after Telegram authentication and retries legacy
  localStorage imports idempotently before clearing the local copy. Verify the
  PostgreSQL integration test on the disposable security-test database before
  applying this migration to production.
- Trade screenshots are stored as private MinIO objects. MinIO and its console
  have no published ports and live only on `diarytrader_internal`. The backend
  receives only a bucket-scoped application credential; root credentials are
  never injected into the API container. Presigned reads expire after one
  hour. Keep `diarytrader_minio_data` alongside the database volume in
  backups and rollback plans.
- **MinIO image-source blocker:** MinIO's official Docker Hub repositories were
  withdrawn in September 2026; its Quay images have also been reported as no
  longer anonymously pullable. Compose now references the pinned Quay images,
  but do not start production until image access is verified with a trusted
  credential or an alternative S3-compatible service is explicitly approved.
  Do not use an unverified third-party mirror.
- Confirm rate-limit and cleanup maintenance schedules before enabling real
  users. When enabled, inject `.env.maintenance` only into a dedicated bounded
  cleanup process; never expose `app_maintenance` credentials to the API or
  migration service. Do not run destructive cleanup without a reviewed
  retention policy and backup.

## Resource budget

Initial Compose limits: PostgreSQL 512 MiB, backend 512 MiB, frontend 128 MiB,
MinIO 384 MiB, the one-shot MinIO provisioner 128 MiB, the migration runner
512 MiB, and the RLS key provisioner 256 MiB.
The one-shot migration, RLS key, and MinIO provisioning tasks execute before
backend traffic is enabled. These are conservative starting ceilings, not
measured guarantees. Reassess with live `docker stats` before inviting users.
Do not add Redis, Valkey, or another database for this first deployment.

## Rollback

Stop only DiaryTrader services:
`docker compose -f docker-compose.production.yml stop frontend backend minio`

Do not remove the PostgreSQL or MinIO volumes. Do not use `down -v`,
`volume prune`, or broad Docker cleanup commands. Keep database and object
storage backups and migration rollback decisions separate from container
rollback.
