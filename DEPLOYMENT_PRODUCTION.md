# DiaryTrader production deployment (draft)

Target: `https://dt.reborned.ru` on the existing Finnish VPS.

This deployment is deliberately isolated from Reborned/Remnawave:
- Docker project name: `diarytrader`
- Docker network: `diarytrader_internal` (created on the VPS as a dedicated internal bridge, subnet `172.31.0.0/24`, gateway `172.31.0.1`; Compose ownership labels match project `diarytrader`).
- PostgreSQL volume: `diarytrader_postgres_data`
- No published container ports. Host Nginx connects directly to fixed container
  addresses on the isolated bridge: API 172.31.0.10:3001, frontend
  172.31.0.11:8080, private storage 172.31.0.12 (MinIO :9000 or Garage :3900; Garage is not production-approved).
- No public database port and no additional UFW rule.
- Do not use the Remnawave PostgreSQL instance, Redis/Valkey, network, volumes,
  containers, or Compose project.

## Status

This is a deployment template, not an instruction to deploy immediately.
Do not start services until host resources, port availability, certificate,
Nginx configuration, database bootstrap values, Telegram secrets, and cookie
behavior have been checked. Never run `docker compose down -v`.

## Files

- `docker-compose.production.yml`: shared isolated production services, independent of the object-storage provider.
- `docker-compose.minio.yml`: MinIO storage provider overlay and one-shot bucket/user initialization.
- `docker-compose.garage.yml`: Garage storage provider overlay with persistent metadata/data volumes; single-node candidate only.
- `Dockerfile.frontend`: production Vite build and static Nginx image.
- `backend/Dockerfile`: backend build/runtime image.
- `deploy/frontend-nginx.conf`: SPA fallback inside frontend container.
- `deploy/nginx-dt-acme.conf.example`: temporary HTTP-only ACME challenge site.
- `deploy/nginx-dt.reborned.ru.conf.example`: final host Nginx TLS template.
- `.env.production.example`: restricted backend API environment template.
- `.env.migrations.example`: one-shot migration environment template.
- `.env.rls-key.example`: one-shot RLS key provisioning template.
- `.env.maintenance.example`: optional cleanup-job environment template.
- `.env.minio-root.example` and `.env.minio-app.example`: MinIO-only credentials, used by MinIO and its provisioner/backend.
- `.env.garage-root.example`: Garage RPC/admin/metrics secrets, used only by Garage.
- `.env.garage-app.example`: Garage bucket-scoped application key, used by backend.
- `deploy/minio/trades-policy.json`: MinIO least-privilege bucket policy.
- `deploy/garage/garage.toml` and `deploy/garage/provision.sh`: Garage config and least-privilege bucket/key provisioning.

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
7. For MinIO only: `.env.minio-root` and `.env.minio-app`, based on their
   examples. The root credentials are mounted only into MinIO and its one-shot
   provisioner. The app key is bucket-scoped and is mounted into backend and
   provisioner.
8. For Garage only: `.env.garage-root`, based on
   `.env.garage-root.example`, contains independent `GARAGE_RPC_SECRET`,
   `GARAGE_ADMIN_TOKEN`, and `GARAGE_METRICS_TOKEN`. It is mounted only into
   Garage. `.env.garage-app`, based on `.env.garage-app.example`, contains the
   dedicated bucket-scoped key created by `deploy/garage/provision.sh`; the
   application key commonly has a 26-character ID and 64-character secret.
   Never put Garage admin/RPC secrets in the backend env file.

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
   Then create `.env.bootstrap`, `.env.production`, `.env.migrations`, and
   `.env.rls-key`. Create `.env.maintenance` only when cleanup jobs are enabled.
   Select exactly one storage provider and its credential files:
   - MinIO: `.env.minio-root` and `.env.minio-app`.
   - Garage: `.env.garage-root` and `.env.garage-app`.
   Set `OBJECT_STORAGE_*` in `.env.production` to the selected provider. Set
   `DT_STORAGE_ENV_FILE` and `COMPOSE_FILES` for every subsequent Compose command:
   - MinIO: `export DT_STORAGE_ENV_FILE=./.env.minio-app; COMPOSE_FILES='-f docker-compose.production.yml -f docker-compose.minio.yml'`.
   - Garage: `export DT_STORAGE_ENV_FILE=./.env.garage-app; COMPOSE_FILES='-f docker-compose.production.yml -f docker-compose.garage.yml'`.
   Never start both provider overlays together. Garage is not approved for live
   production while its single-node redundancy and off-host backup blockers remain.
   Do not start the production stack while required placeholders remain.
4. Review the backend bootstrap SQL and the `db-bootstrap` profile. The
   bootstrap script creates only DiaryTrader application roles in the
   dedicated DiaryTrader database. Build its utility image:
   `docker compose $COMPOSE_FILES build db-bootstrap`
5. Start only the database:
   `docker compose $COMPOSE_FILES up -d db`
6. After confirming the database is healthy, run the one-time role bootstrap:
   `docker compose $COMPOSE_FILES --profile bootstrap run --rm db-bootstrap`
7. Build the backend image and apply migrations with the migration-only
   `app_owner` connection before starting the API service:
   `docker compose $COMPOSE_FILES build backend`
   `docker compose $COMPOSE_FILES --profile migrate run --rm migrate`
   The one-shot `migrate` service receives only `.env.migrations` with the
   `app_owner` URL. The long-running `backend` service never receives these
   credentials.
8. Provision the private RLS key before starting the API:
   `docker compose $COMPOSE_FILES --profile rls-key run --rm provision-rls-key`
   This one-shot service receives `.env.rls-key`, verifies the database role,
   inserts the key into `app_private.rls_context_keys`, and refuses to replace
   existing key material. The key ID and value must exactly match
   `.env.production`.
9. Provision the selected storage provider before backend startup:
   - MinIO: the `minio-init` one-shot service runs automatically as a backend
     dependency and creates the private bucket plus its bucket-scoped app key.
   - Garage: for isolated testing only, start Garage first with
     `docker compose $COMPOSE_FILES up -d garage`, wait until it is healthy,
     then run `GARAGE_CONTAINER=diarytrader-garage OBJECT_STORAGE_BUCKET=diarytrader-private GARAGE_KEY_NAME=diarytrader-app sh deploy/garage/provision.sh`.
     Save the one-time Key ID and Secret in `.env.garage-app` and set mode 600.
     Do not start backend until this file is complete. Garage single-node is
     not approved for production deployment; see the blockers below.
10. Start backend and frontend:
    `docker compose $COMPOSE_FILES up -d backend frontend`
11. Check health and logs without printing environment variables:
    `docker compose $COMPOSE_FILES ps`
    `docker compose $COMPOSE_FILES logs --tail=100 backend`
12. Issue the dedicated certificate without touching existing sites: create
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
- Trade screenshots are stored as private S3 objects. Use exactly one provider
  overlay. MinIO and Garage have no published host ports; the S3 API is reachable
  only on `diarytrader_internal`. The backend receives only a bucket-scoped app
  credential; MinIO root or Garage admin/RPC credentials are never injected into
  the API container. Presigned reads expire after one hour. Back up the selected
  provider's data together with the database, but keep object-storage recovery
  independent from PostgreSQL rollback.
- **MinIO image-source blocker:** MinIO's official Docker Hub repositories were
  withdrawn in September 2026; its Quay images have also been reported as no
  longer anonymously pullable. The MinIO overlay references pinned Quay images,
  but do not start it until image access is verified with a trusted credential.
  Do not use an unverified third-party mirror.
- **Garage single-node blocker:** the current Garage overlay uses
  `replication_factor = 1`. Garage's official quick-start explicitly says this
  single-node deployment has no data redundancy and should not be used in
  production. Before reconsidering it, choose an independent off-host backup
  destination, implement consistent metadata + object-data backups, perform a
  restore test on a fresh instance, and add capacity monitoring/alerting. A
  persistent Docker volume alone does not protect against VPS or disk loss.
- Confirm rate-limit and cleanup maintenance schedules before enabling real
  users. When enabled, inject `.env.maintenance` only into a dedicated bounded
  cleanup process; never expose `app_maintenance` credentials to the API or
  migration service. Do not run destructive cleanup without a reviewed
  retention policy and backup.

## Resource budget

Initial Compose limits: PostgreSQL 512 MiB, backend 512 MiB, frontend 128 MiB,
selected object-storage service 384 MiB, MinIO one-shot provisioner 128 MiB,
the migration runner 512 MiB, and the RLS key provisioner 256 MiB. Garage is
configured with a 384 MiB ceiling as well. The one-shot migration, RLS key,
and selected provider provisioning must finish before backend traffic is
enabled. These are conservative starting ceilings, not measured guarantees.
Reassess with live `docker stats` before inviting users.
Do not add Redis, Valkey, or another database for this first deployment.

## Rollback

Stop only DiaryTrader services:
`docker compose $COMPOSE_FILES stop frontend backend`
Then stop only the selected storage service (`minio` or `garage`) if required.

Do not remove the PostgreSQL, MinIO, or Garage volumes. Do not use `down -v`,
`volume prune`, or broad Docker cleanup commands. Keep database and object
storage backups and migration rollback decisions separate from container
rollback.
