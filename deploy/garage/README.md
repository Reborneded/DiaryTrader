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

## Production caveats

A single Garage node has no replication and is not a resilient production storage design by itself. Before production use, decide on independent backups and restore testing, disk quotas/capacity, monitoring, and a recovery plan. Do not expose Garage admin API (port 3903) publicly. The S3 API should only be reachable from the backend over the private network.

This document does not deploy Garage or change the production Compose stack. Provider-specific production Compose wiring and operational backup policy must be reviewed before switching the live service.
