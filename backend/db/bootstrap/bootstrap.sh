#!/usr/bin/env sh
#
# Bootstrap the DiaryTrader PostgreSQL roles and database-level grants.
#
# Secrets are read from the environment only — never from files, never from
# command-line arguments, never echoed.
#
# Required environment variables:
#   ADMIN_DATABASE_URL  - administrative connection string (setup only)
#   APP_DB_NAME         - target database name
#   APP_OWNER_PASSWORD  - password for app_owner (migration role)
#   APP_API_PASSWORD    - password for app_api   (runtime role)
#
# Requires psql >= 15 on PATH. Idempotent: safe to re-run on an existing
# database. Never modifies the administrator account or its password.
set -eu

: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
: "${APP_DB_NAME:?APP_DB_NAME is required}"
: "${APP_OWNER_PASSWORD:?APP_OWNER_PASSWORD is required}"
: "${APP_API_PASSWORD:?APP_API_PASSWORD is required}"

# Ensure the secrets are exported so psql can read them via \getenv
# (they are NOT passed on the command line).
export APP_DB_NAME APP_OWNER_PASSWORD APP_API_PASSWORD

if ! command -v psql >/dev/null 2>&1; then
  echo 'ERROR: psql is not installed or not on PATH.' >&2
  exit 1
fi

psql_version="$(psql --version | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p')"
if [ -z "$psql_version" ] || [ "$psql_version" -lt 15 ]; then
  echo "ERROR: psql >= 15 is required (found: $(psql --version))." >&2
  exit 1
fi

dir="$(cd "$(dirname "$0")" && pwd)"

echo 'Applying 01_roles.sql ...'
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$dir/01_roles.sql"

echo 'Applying 02_grants.sql ...'
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$dir/02_grants.sql"

echo 'Applying 03_migration_tracking.sql ...'
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f "$dir/03_migration_tracking.sql"

echo 'Bootstrap complete. Run migrations next (npm run migrate:up).'
