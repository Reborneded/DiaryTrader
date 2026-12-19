# DiaryTrader production deployment (draft)

Target: `https://dt.reborned.ru` on the existing Finnish VPS.

This deployment is deliberately isolated from Reborned/Remnawave:
- Docker project name: `diarytrader`
- Docker network: `diarytrader_internal`
- PostgreSQL volume: `diarytrader_postgres_data`
- Host loopback ports only: frontend `127.0.0.1:3100`, API `127.0.0.1:3101`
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
- `deploy/nginx-dt.reborned.ru.conf.example`: host Nginx template.
- `.env.production.example`: backend environment template.

## Required local secret files on VPS

Create these files in the deployment root. Do not commit them:

1. `.env` - contains only `POSTGRES_ADMIN_PASSWORD`.
2. `.env.bootstrap` - contains `ADMIN_DATABASE_URL`,
   `APP_OWNER_PASSWORD`, `APP_API_PASSWORD`, and
   `APP_MAINTENANCE_PASSWORD`.
3. `.env.production` - based on `.env.production.example`, with real
   authentication keys and DB URLs.

Set permissions to owner-only (`chmod 600`). Use URL-safe hexadecimal
passwords for PostgreSQL role passwords so the connection URLs need no
percent-encoding. Generate every cryptographic key independently. Never reuse
one key for multiple purposes. Do not paste secrets into chat or GitHub.

The PostgreSQL administrator password in `.env` must match the password
embedded in `ADMIN_DATABASE_URL` in `.env.bootstrap`. The app role passwords
must match the corresponding URLs in `.env.production`.

## First deployment sequence (operator-reviewed)

1. Verify free host ports 3100 and 3101, Docker capacity, and current resource
   usage. Verify that no existing Reborned container or network will be changed.
2. Copy the repository to a dedicated path such as `/opt/diarytrader` and
   select this deployment branch. Keep the existing Reborned deployment
   directory separate.
3. Create the three secret files above from the templates. Do not start the
   production stack while placeholders remain.
4. Review the backend bootstrap SQL and the `db-bootstrap` profile. The
   bootstrap script creates only DiaryTrader application roles in the
   dedicated DiaryTrader database.
5. Start only the database:
   `docker compose -f docker-compose.production.yml up -d db`
6. After confirming the database is healthy, run the one-time role bootstrap:
   `docker compose -f docker-compose.production.yml --profile bootstrap run --rm db-bootstrap`
7. Start backend and frontend images:
   `docker compose -f docker-compose.production.yml up -d --build backend frontend`
8. Apply migrations with the migration-only `app_owner` connection:
   `docker compose -f docker-compose.production.yml run --rm backend npm run migrate:up:dist`
   If migrations must run before the backend can become healthy, use the
   migration one-off immediately after database bootstrap and before starting
   the backend service.
9. Check health and logs without printing environment variables:
   `docker compose -f docker-compose.production.yml ps`
   `docker compose -f docker-compose.production.yml logs --tail=100 backend`
10. Only after the certificate is issued and both loopback endpoints pass
    local checks, install the host Nginx template as a separate site, run
    `nginx -t`, and reload Nginx. Never replace or edit the existing
    Reborned site files as part of this deployment.

## Important items requiring validation before production

- Confirm the backend health endpoint path and that the image healthcheck
  matches the actual route.
- Confirm bootstrap service behavior with the exact current bootstrap script
  and PostgreSQL image before first production use.
- Determine the actual Docker host-gateway address seen by the backend.
  Set `TRUSTED_PROXY_CIDRS` to that exact peer CIDR only. The Nginx template
  overwrites `X-Forwarded-For` with one client IP.
- Verify the correct `SameSite` policy and cookie delivery in Telegram
  Android/iOS WebViews. The template intentionally leaves this unresolved.
- Verify the RLS context key is provisioned in the database according to the
  migration instructions before enabling authenticated user traffic.
- Confirm that the current frontend still stores trade journal data in
  localStorage. Production auth does not by itself provide cross-device
  journal synchronization or server-side trade CRUD.
- Confirm rate-limit and cleanup maintenance schedules before enabling real
  users. Do not run destructive cleanup against production without a reviewed
  retention policy and backup.

## Resource budget

Initial Compose limits: PostgreSQL 512 MiB, backend 512 MiB, frontend 128 MiB.
These are conservative starting ceilings, not measured guarantees. Reassess
with live `docker stats` before inviting users. Do not add Redis, Valkey,
MinIO, or another database for this first deployment.

## Rollback

Stop only DiaryTrader services:
`docker compose -f docker-compose.production.yml stop frontend backend`

Do not remove the PostgreSQL volume. Do not use `down -v`, `volume prune`,
or broad Docker cleanup commands. Keep database backups and migration
rollback decisions separate from container rollback.
