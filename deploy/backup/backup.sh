#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

DEPLOY_ROOT="${DT_DEPLOY_ROOT:-/opt/diarytrader}"
STAGING_ROOT="${DT_BACKUP_STAGING_ROOT:-/var/backups/diarytrader}"
CACHE_ROOT="${DT_RESTIC_CACHE_ROOT:-/var/cache/restic/diarytrader}"
B2_KEY_FILE="${DT_B2_KEY_FILE:-/root/bb_key.txt}"
RESTIC_PASSWORD_FILE="${DT_RESTIC_PASSWORD_FILE:-/root/.config/restic/diarytrader-production.password}"
RESTIC_REPOSITORY="s3:https://s3.eu-central-003.backblazeb2.com/diarytrader-backup/restic/diarytrader-production"
B2_MAX_BYTES="${DT_B2_MAX_BYTES:-8589934592}"

DB_CONTAINER="diarytrader-db"
BACKEND_CONTAINER="diarytrader-backend"
GARAGE_CONTAINER="diarytrader-garage"
FRONTEND_CONTAINER="diarytrader-frontend"
GARAGE_META_VOLUME="diarytrader_garage_meta"
GARAGE_DATA_VOLUME="diarytrader_garage_data"

BACKEND_STOPPED=0
GARAGE_STOPPED=0
WORK_DIR=""

usage() {
  cat <<'EOF'
Usage: backup.sh [--check-only]

  --check-only  Run preflight checks; do not pause services or upload backup data.
  --help        Show this help.

A normal run creates one encrypted production Restic snapshot, verifies it,
applies retention, and restarts only the DiaryTrader backend and Garage containers.
It does not install a schedule or modify Docker volumes.
EOF
}

log() { printf '[diarytrader-backup] %s\n' "$*"; }
die() { log "ERROR: $*"; exit 1; }

CHECK_ONLY=0
case "${1:-}" in
  "") ;;
  --check-only) CHECK_ONLY=1 ;;
  --help|-h) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

[[ "${EUID}" -eq 0 ]] || die "run as root"
[[ "$B2_MAX_BYTES" =~ ^[0-9]+$ ]] || die "DT_B2_MAX_BYTES must be an integer"
for command in docker restic python3 du df stat flock date mktemp awk seq; do
  command -v "$command" >/dev/null 2>&1 || die "required command missing: $command"
done

[[ -d "$DEPLOY_ROOT" ]] || die "deployment directory missing: $DEPLOY_ROOT"
[[ -f "$DEPLOY_ROOT/docker-compose.production.yml" ]] || die "production Compose file missing"
[[ -f "$DEPLOY_ROOT/docker-compose.garage.yml" ]] || die "Garage Compose overlay missing"
[[ -f "$DEPLOY_ROOT/deploy/backup/check_b2_usage.py" ]] || die "B2 usage checker missing"

for file in .env .env.bootstrap .env.production .env.migrations .env.rls-key .env.garage-root .env.garage-app; do
  path="$DEPLOY_ROOT/$file"
  [[ -f "$path" ]] || die "required secret/config file missing: $path"
  [[ "$(stat -c '%a' "$path")" == "600" ]] || die "file permissions must be 600: $path"
  [[ "$(stat -c '%U' "$path")" == "root" ]] || die "file must be owned by root: $path"
done

[[ -f "$B2_KEY_FILE" ]] || die "B2 application key file missing"
[[ "$(stat -c '%a' "$B2_KEY_FILE")" == "600" ]] || die "B2 key file permissions must be 600"
[[ "$(stat -c '%U' "$B2_KEY_FILE")" == "root" ]] || die "B2 key file must be owned by root"
[[ -s "$RESTIC_PASSWORD_FILE" ]] || die "production Restic password file missing"
[[ "$(stat -c '%a' "$RESTIC_PASSWORD_FILE")" == "600" ]] || die "Restic password file permissions must be 600"
[[ "$(stat -c '%U' "$RESTIC_PASSWORD_FILE")" == "root" ]] || die "Restic password file must be owned by root"

mkdir -p "$STAGING_ROOT" "$CACHE_ROOT"
chmod 700 "$STAGING_ROOT" "$CACHE_ROOT"

exec 9>/run/lock/diarytrader-backup.lock
flock -n 9 || die "another DiaryTrader backup is running"

require_container() {
  local name="$1" expected="$2" actual
  actual="$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null)" || die "container missing: $name"
  [[ "$actual" == "$expected" ]] || die "container $name state is $actual, expected $expected"
}

require_healthy() {
  local name="$1" status
  status="$(docker inspect -f '{{.State.Health.Status}}' "$name" 2>/dev/null)" || die "health state unavailable: $name"
  [[ "$status" == "healthy" ]] || die "container $name is not healthy: $status"
}

require_container "$DB_CONTAINER" running
require_container "$BACKEND_CONTAINER" running
require_container "$GARAGE_CONTAINER" running
require_container "$FRONTEND_CONTAINER" running
require_healthy "$DB_CONTAINER"
require_healthy "$BACKEND_CONTAINER"
require_healthy "$GARAGE_CONTAINER"

for volume in "$GARAGE_META_VOLUME" "$GARAGE_DATA_VOLUME" diarytrader_postgres_data; do
  docker volume inspect "$volume" >/dev/null 2>&1 || die "required Docker volume missing: $volume"
done

(
  cd "$DEPLOY_ROOT"
  DT_STORAGE_ENV_FILE=./.env.garage-app \
    docker compose -f docker-compose.production.yml -f docker-compose.garage.yml config --quiet
) || die "Garage Compose configuration validation failed"

# Parse the labelled key file without printing or persisting its values.
B2_CREDENTIALS="$(python3 - "$B2_KEY_FILE" <<'PY'
from pathlib import Path
import sys
fields = {}
for line in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines():
    key, sep, value = line.partition(":")
    if not sep or not key.strip() or not value.strip():
        raise SystemExit("invalid B2 credential file")
    fields[key.strip()] = value.strip()
if not {"keyID", "applicationKey"}.issubset(fields):
    raise SystemExit("missing B2 credential labels")
access, secret = fields["keyID"], fields["applicationKey"]
if any(ord(c) < 32 or ord(c) == 127 for c in access + secret):
    raise SystemExit("control character in B2 credentials")
print(access)
print(secret)
PY
)" || die "could not parse B2 application key file"
IFS=$'\n' read -r AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY <<< "$B2_CREDENTIALS"
unset B2_CREDENTIALS
[[ -n "$AWS_ACCESS_KEY_ID" && -n "$AWS_SECRET_ACCESS_KEY" ]] || die "B2 credentials are empty"
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export AWS_DEFAULT_REGION=eu-central-003
export RESTIC_REPOSITORY
RESTIC_REPOSITORY="s3:https://s3.eu-central-003.backblazeb2.com/diarytrader-backup/restic/diarytrader-production"
export RESTIC_PASSWORD_FILE
RESTIC_PASSWORD_FILE="$RESTIC_PASSWORD_FILE"
export RESTIC_CACHE_DIR="$CACHE_ROOT"

USAGE_REPORT="$(python3 "$DEPLOY_ROOT/deploy/backup/check_b2_usage.py" --key-file "$B2_KEY_FILE" --max-bytes "$B2_MAX_BYTES" --require-lifecycle)" \
  || die "B2 capacity/lifecycle guard failed"
printf '%s\n' "$USAGE_REPORT"
CURRENT_B2_BYTES="$(awk -F': ' '/Stored bytes \(all versions\)/ {print $2}' <<< "$USAGE_REPORT")"
[[ "$CURRENT_B2_BYTES" =~ ^[0-9]+$ ]] || die "could not parse B2 usage"

META_MOUNT="$(docker volume inspect -f '{{.Mountpoint}}' "$GARAGE_META_VOLUME")"
DATA_MOUNT="$(docker volume inspect -f '{{.Mountpoint}}' "$GARAGE_DATA_VOLUME")"
[[ -d "$META_MOUNT" && -d "$DATA_MOUNT" ]] || die "Garage volume mountpoint unavailable"

DB_BYTES="$(docker exec --user postgres "$DB_CONTAINER" psql -U postgres -d diarytrader -Atqc "SELECT pg_database_size('diarytrader')")"
[[ "$DB_BYTES" =~ ^[0-9]+$ ]] || die "could not estimate PostgreSQL database size"
META_BYTES="$(du -sb "$META_MOUNT" | awk '{print $1}')"
DATA_BYTES="$(du -sb "$DATA_MOUNT" | awk '{print $1}')"
DEPLOY_BYTES="$(du -sb --exclude=.git --exclude=node_modules --exclude=dist --exclude=coverage --exclude=.cache "$DEPLOY_ROOT" | awk '{print $1}')"
ESTIMATE_BYTES=$((DB_BYTES + META_BYTES + DATA_BYTES + DEPLOY_BYTES))
if (( CURRENT_B2_BYTES + ESTIMATE_BYTES > B2_MAX_BYTES )); then
  die "conservative source-size estimate would exceed the B2 safety ceiling; no services were stopped"
fi

FREE_BYTES="$(df -PB1 "$STAGING_ROOT" | awk 'NR == 2 {print $4}')"
if (( FREE_BYTES < DB_BYTES + 536870912 )); then
  die "insufficient local free space for a PostgreSQL dump; no services were stopped"
fi

restic snapshots >/dev/null || die "production Restic repository is not initialized or cannot be opened"
log "Preflight passed. Estimated source bytes: $ESTIMATE_BYTES; current B2 bytes: $CURRENT_B2_BYTES"

if (( CHECK_ONLY == 1 )); then
  log "PREFLIGHT_OK (no service was stopped and no backup data was uploaded)"
  exit 0
fi

WORK_DIR="$(mktemp -d "$STAGING_ROOT/run.XXXXXXXX")"
chmod 700 "$WORK_DIR"

wait_healthy_for() {
  local name="$1" attempt status
  for attempt in $(seq 1 90); do
    status="$(docker inspect -f '{{.State.Health.Status}}' "$name" 2>/dev/null || true)"
    [[ "$status" == "healthy" ]] && return 0
    [[ "$status" == "unhealthy" ]] && return 1
    sleep 2
  done
  return 1
}

restore_services() {
  local running
  if (( GARAGE_STOPPED == 1 )); then
    running="$(docker inspect -f '{{.State.Running}}' "$GARAGE_CONTAINER" 2>/dev/null || echo false)"
    if [[ "$running" != "true" ]]; then docker start "$GARAGE_CONTAINER" >/dev/null || return 1; fi
    wait_healthy_for "$GARAGE_CONTAINER" || return 1
    GARAGE_STOPPED=0
    log "Garage is healthy again"
  fi
  if (( BACKEND_STOPPED == 1 )); then
    running="$(docker inspect -f '{{.State.Running}}' "$BACKEND_CONTAINER" 2>/dev/null || echo false)"
    if [[ "$running" != "true" ]]; then docker start "$BACKEND_CONTAINER" >/dev/null || return 1; fi
    wait_healthy_for "$BACKEND_CONTAINER" || return 1
    BACKEND_STOPPED=0
    log "Backend is healthy again"
  fi
  return 0
}

cleanup() {
  local result="$?"
  trap - EXIT
  set +e
  if ! restore_services; then
    log "CRITICAL: failed to restore service health; inspect DiaryTrader containers immediately"
    (( result == 0 )) && result=1
  fi
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" && "$WORK_DIR" == "$STAGING_ROOT"/run.* ]]; then
    rm -rf -- "$WORK_DIR"
  fi
  exit "$result"
}
trap cleanup EXIT

BACKEND_STOPPED=1
docker stop --time 30 "$BACKEND_CONTAINER" >/dev/null
log "Backend paused"

docker exec "$GARAGE_CONTAINER" /garage meta snapshot
log "Garage metadata snapshot created"

docker exec --user postgres "$DB_CONTAINER" pg_dump -U postgres -Fc -d diarytrader > "$WORK_DIR/diarytrader.dump"
docker exec --user postgres "$DB_CONTAINER" pg_dumpall -U postgres --globals-only > "$WORK_DIR/globals.sql"
docker exec --user postgres "$DB_CONTAINER" psql -U postgres -d diarytrader -Atqc "SHOW server_version" > "$WORK_DIR/postgres-version.txt"
[[ -s "$WORK_DIR/diarytrader.dump" && -s "$WORK_DIR/globals.sql" ]] || die "PostgreSQL dump output is empty"

{
  printf 'created_at_utc=%s\n' "$(date -u +%FT%TZ)"
  printf 'postgres_container_image=%s\n' "$(docker inspect -f '{{.Config.Image}}' "$DB_CONTAINER")"
  printf 'garage_container_image=%s\n' "$(docker inspect -f '{{.Config.Image}}' "$GARAGE_CONTAINER")"
  printf 'postgres_server_version=%s\n' "$(cat "$WORK_DIR/postgres-version.txt")"
  printf 'garage_meta_volume=%s\n' "$GARAGE_META_VOLUME"
  printf 'garage_data_volume=%s\n' "$GARAGE_DATA_VOLUME"
} > "$WORK_DIR/manifest.txt"

GARAGE_STOPPED=1
docker stop --time 30 "$GARAGE_CONTAINER" >/dev/null
log "Garage stopped cleanly; reading its volumes"

restic backup \
  --host "$(hostname -f)" \
  --tag diarytrader \
  --tag production \
  --tag postgres-garage \
  --exclude "$DEPLOY_ROOT/.git" \
  --exclude '**/node_modules' \
  --exclude '**/dist' \
  --exclude '**/coverage' \
  --exclude '**/.cache' \
  --exclude '**/*.log' \
  "$WORK_DIR" "$META_MOUNT" "$DATA_MOUNT" "$DEPLOY_ROOT"

restic check
restic forget --keep-daily 3 --keep-weekly 2 --keep-monthly 1 --prune
restic check

POST_USAGE_REPORT="$(python3 "$DEPLOY_ROOT/deploy/backup/check_b2_usage.py" --key-file "$B2_KEY_FILE" --max-bytes "$B2_MAX_BYTES")" \
  || die "post-backup B2 safety ceiling reached"
printf '%s\n' "$POST_USAGE_REPORT"

restore_services || die "could not restart DiaryTrader services after backup"
log "BACKUP_AND_RESTORE_SERVICES_OK"
