# Garage provisioning for DiaryTrader

DiaryTrader uses the S3 API for screenshot objects. Garage is configured as an S3-compatible provider; its signing region must match the Garage s3_region (the tested setup uses garage).

## Backend settings

Set these values in the backend environment:

```dotenv
OBJECT_STORAGE_ENDPOINT=garage
OBJECT_STORAGE_PORT=3900
OBJECT_STORAGE_USE_SSL=false
OBJECT_STORAGE_REGION=garage
OBJECT_STORAGE_BUCKET=diarytrader-private
```

Keep the generated access key and secret in a separate, permission-restricted env file. Start from .env.garage-app.example, save the real file as .env.garage-app, and apply mode 600. Never commit the real file or paste credentials into chat/logs.

## Create bucket and app key

Run on the host that runs Garage, after Garage is healthy:

```sh
GARAGE_CONTAINER=diarytrader-garage \
OBJECT_STORAGE_BUCKET=diarytrader-private \
GARAGE_KEY_NAME=diarytrader-app \
sh deploy/garage/provision.sh
```

The script creates the bucket if missing, creates a new dedicated key, and grants only read and write on that bucket. It deliberately does not grant --owner. It prints the Key ID and Secret key once; save them immediately. If the key name already exists, the script stops because Garage does not reveal the secret again.

## Switching providers

- MinIO: OBJECT_STORAGE_REGION=us-east-1 (default), use its own endpoint and credentials.
- Garage: OBJECT_STORAGE_REGION=garage for the tested Garage configuration, use Garage endpoint and credentials.
- Other S3-compatible providers: set OBJECT_STORAGE_REGION to the provider required SigV4 region.

The backend uses one S3 client and the same private-object operations for each provider. Garage does not implement AWS bucket policies or ACLs; access is controlled through Garage bucket/key grants. Keep the bucket private and use a dedicated key with only the permissions the application needs.

## Compose deployment wiring (preparation only)

The repository keeps the shared application stack and storage providers in separate Compose files:

- MinIO: `docker-compose.production.yml` + `docker-compose.minio.yml`.
- Garage: `docker-compose.production.yml` + `docker-compose.garage.yml`.

For Garage, copy `.env.garage-root.example` to `.env.garage-root` and `.env.garage-app.example` to `.env.garage-app`. Generate independent secrets for `GARAGE_RPC_SECRET`, `GARAGE_ADMIN_TOKEN`, and `GARAGE_METRICS_TOKEN`; store them in `.env.garage-root` with mode 600. The application key is created separately by `provision.sh` and stored in `.env.garage-app` with mode 600.

The backend provider credential file is selected at Compose time. On Linux, run commands with `DT_STORAGE_ENV_FILE=./.env.garage-app` in the environment. For example, validate the merged configuration with:

```sh
DT_STORAGE_ENV_FILE=./.env.garage-app docker compose -f docker-compose.production.yml -f docker-compose.garage.yml config --quiet
```

The Garage overlay uses fixed internal address `172.31.0.12`, the same address reserved for MinIO in its separate overlay. Never start both provider overlays at once. Garage's S3 API is available only on the private `diarytrader_internal` network; no host ports are published. The admin API is not published to the host either.

## Production blockers

**This single-node setup is a compatibility/deployment candidate, not a resilient production storage design.** Garage's official quick-start explicitly says a single-node deployment has no data redundancy and should not be used in production. A disk or VPS failure can make every stored screenshot unavailable. Persistent Docker volumes protect against container recreation, not host or disk loss.

Before any live switch, all of the following remain mandatory:

1. Choose an independent off-host backup destination and configure credentials without committing them.
2. Back up both Garage metadata and object data consistently, including a tested restore to a fresh instance. An object-only copy is not enough to rebuild bucket/key metadata.
3. Set a storage capacity limit based on actual free disk space and add disk/volume monitoring and alerting.
4. Verify Garage's service health check and the complete backend upload/read/presign/delete lifecycle in the actual merged Compose network.
5. Confirm the production migration/rollback plan and explicitly approve the live switch.

Do not expose Garage admin API (port 3903) or RPC (3901) publicly. The S3 API should only be reachable from the backend over the private network. Do not remove the old MinIO volume or any PostgreSQL volume during a provider switch.
