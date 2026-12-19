#!/bin/sh
# Provision one private Garage bucket and a dedicated least-privilege app key.
# Run manually on the Garage host. The generated secret is printed only once.
set -eu

GARAGE_CONTAINER="${GARAGE_CONTAINER:-diarytrader-garage}"
BUCKET="${OBJECT_STORAGE_BUCKET:-diarytrader-private}"
KEY_NAME="${GARAGE_KEY_NAME:-diarytrader-app}"

command -v docker >/dev/null 2>&1 || { echo "docker is required" >&2; exit 1; }
docker inspect "$GARAGE_CONTAINER" >/dev/null 2>&1 || { echo "Garage container is not present: $GARAGE_CONTAINER" >&2; exit 1; }
docker inspect -f '{{.State.Running}}' "$GARAGE_CONTAINER" | grep -qx true || { echo "Garage container is not running" >&2; exit 1; }

if docker exec "$GARAGE_CONTAINER" /garage bucket info "$BUCKET" >/dev/null 2>&1; then
  echo "Bucket already exists: $BUCKET"
else
  docker exec "$GARAGE_CONTAINER" /garage bucket create "$BUCKET"
fi

if docker exec "$GARAGE_CONTAINER" /garage key info "$KEY_NAME" >/dev/null 2>&1; then
  echo "Key already exists. Garage does not reveal its secret again; choose a new GARAGE_KEY_NAME or rotate the key deliberately." >&2
  exit 1
fi

KEY_OUTPUT="$(docker exec "$GARAGE_CONTAINER" /garage key create "$KEY_NAME")"
if ! docker exec "$GARAGE_CONTAINER" /garage bucket allow --read --write "$BUCKET" --key "$KEY_NAME"; then
  docker exec "$GARAGE_CONTAINER" /garage key delete "$KEY_NAME" >/dev/null 2>&1 || true
  echo "Could not grant bucket permissions; the new key was removed." >&2
  exit 1
fi
printf '%s\n' "$KEY_OUTPUT" | awk '/^Key ID:/ || /^Secret key:/ { print }'
printf '\nStore these credentials in a protected env file (chmod 600). Do not commit or log them.\n'
