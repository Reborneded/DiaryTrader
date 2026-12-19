# DiaryTrader off-site backup design

Status: implementation plan and isolated component validation only. No production backup job is enabled.

## Destination and encryption

- Provider: Backblaze B2, private bucket `diarytrader-backup`.
- Region: `eu-central-003`.
- Production Restic repository prefix: `restic/diarytrader-production`.
- Separate connectivity-test repository: `restic/diarytrader-test`. Do not mix test and production snapshots.
- Restic provides client-side encryption and deduplication before data reaches B2.
- B2 credentials stay in a root-only file on the VPS. The production Restic password must also have a separate offline recovery copy before any production snapshot is accepted as a backup. Never commit credentials or password files.

## Required backup set

A recoverable DiaryTrader backup must contain all of the following:

1. PostgreSQL logical backup:
   - custom-format dump of database `diarytrader` using `pg_dump -Fc`;
   - globals/roles dump using `pg_dumpall --globals-only`;
   - record the PostgreSQL major version and dump timestamp.
2. Garage storage:
   - complete contents of Docker volumes `diarytrader_garage_meta` and `diarytrader_garage_data`;
   - Garage configuration, especially the exact Garage version and `garage.toml`;
   - the metadata snapshot produced by Garage itself.
3. Deployment recovery material:
   - Compose files and required non-secret deployment files;
   - required secret env files only inside the encrypted Restic repository, never in GitHub or plaintext B2 objects.

Garage metadata and object blocks are both required. The metadata directory contains the node identity, cluster configuration, bucket/key metadata, object index and block references. The data directory contains the object data blocks. Backing up only one of these is not a full Garage recovery.

## Consistent capture sequence

The future production script must be conservative and fail closed:

1. Acquire an exclusive lock; verify the exact DiaryTrader containers, Compose files, Docker volumes, credential file permissions and Restic password file.
2. Verify B2 capacity before starting. Use the B2 object-version listing, not only current visible objects, because hidden old versions still consume storage.
3. Stop only `diarytrader-backend` to prevent application writes to PostgreSQL and Garage during the coordinated capture. Do not stop or inspect unrelated containers.
4. While Garage is still running, invoke `/garage meta snapshot` inside `diarytrader-garage`. This is Garage's supported consistent metadata snapshot operation.
5. Create the PostgreSQL custom dump and globals dump from `diarytrader-db`.
6. Stop only `diarytrader-garage` cleanly. Confirm it is stopped before reading its volume contents.
7. Read the actual mountpoints using `docker volume inspect` for the two exact Garage volumes. Never guess Docker's data-root path.
8. Run Restic backup for the dump staging directory, the two stopped Garage volume mountpoints, and the required deployment recovery files.
9. Run `restic check`; record the snapshot ID and resulting repository usage.
10. Restart Garage, wait for its health check, then restart backend and verify both services return healthy. A trap/finalizer must attempt this recovery even if a backup command fails.
11. Apply Restic retention only after the new snapshot is saved and checked. Never prune the only known-good snapshot.

The backend pause is deliberate: it gives the PostgreSQL dump and Garage snapshot a coordinated application-level cut. The frontend can remain running, but API requests will fail during this short backup window. Production scheduling must account for this downtime.

## B2 capacity and retention policy

- Treat the advertised 10 GB free allowance as a hard budget, not a target.
- Initial safety ceiling: 8 GiB total stored object versions, leaving headroom for version retention and in-progress uploads. The exact quota check must be validated against the bucket API before implementation is considered complete.
- Preflight should sum all stored object versions, including hidden versions, and estimate the raw source size before uploading. If the estimate could exceed the safety ceiling, abort before upload. A read-only B2 S3 API test confirmed `list_object_versions` works: 11 versions, 5 delete markers and 3,002 bytes were reported for the current test bucket. An initial read-only lifecycle query returned `NO_LIFECYCLE_RULES`. After approval, one prefix-scoped rule was applied and read back successfully: noncurrent versions expire after 1 day and incomplete multipart uploads abort after 3 days.
- Postflight must recheck actual stored bytes. Report usage and remaining headroom.
- Suggested initial Restic retention to validate against actual data size: 3 daily, 2 weekly, 1 monthly. Do not apply until a successful new snapshot has been checked.
- The active B2 Lifecycle Rule is scoped to prefix `restic/`: noncurrent versions expire after 1 day and incomplete multipart uploads abort after 3 days. Current object versions are not expired. Do not apply a bucket-wide lifecycle rule if the bucket may later contain unrelated files.
- B2 Lifecycle Rules run periodically, not immediately. Hidden versions continue to count toward storage until physically deleted. The quota guard must count them.
- Object Lock is currently disabled; keep it disabled for this rotation design.

## Restore procedure

Restore must never overwrite production automatically.

1. Restore a selected Restic snapshot into a new, empty staging directory.
2. Verify Restic integrity and compare the dump/checksum manifest.
3. Provision a separate disposable PostgreSQL instance; restore globals/roles first, then restore the custom database dump with `pg_restore`.
4. Provision a fresh disposable Garage instance using the same Garage version and CPU architecture. Restore the complete metadata and data volume contents while Garage is stopped, then start it and verify node status and object reads.
5. Only after a successful isolated restore test may a separate operator-approved production recovery procedure be written.

LMDB metadata is architecture-specific. A recovery test must use the same architecture as the source unless Garage's documented migration procedure is used.

## Implementation files

- `check_b2_usage.py` counts all B2 object versions, including hidden noncurrent versions, and enforces the 8 GiB safety ceiling. It can also fail closed unless the required `restic/` lifecycle rules are enabled.
- `b2-lifecycle-policy.example.xml` matches the active B2 lifecycle configuration: expire noncurrent versions after one day and abort incomplete multipart uploads after three days. It does not expire current objects or remove orphan delete markers.
- `backup.sh` is the planned production backup runner. It requires the production stack, the production Restic repository/password, and the lifecycle guard to be ready. It has a `--check-only` preflight mode. It is not deployed to the VPS and has not been run against production.
- Backblaze's S3 Lifecycle API replaces the bucket's lifecycle configuration. If this API is used to manage rules, do not manage them through the web console or Native API afterward. Preserve any future rules when updating the configuration.

## Validation completed

- B2 bucket HEAD and object listing succeeded.
- A temporary B2 object was uploaded, downloaded, byte-compared and deleted.
- Restic 0.16.4 created an encrypted repository under `restic/diarytrader-test`; a test file was backed up, `restic check` reported no errors, and restore passed a byte-for-byte comparison.
- A disposable local Garage v2.6.0 instance successfully ran `/garage meta snapshot`.
- Its stopped metadata/data named volumes were copied into new named volumes using a helper container. A second Garage v2.6.0 instance started from the copied volumes and reported the original node ID as healthy.
- A disposable PostgreSQL 16 lab passed `pg_dump -Fc` → `pg_restore` into a fresh database; the restored probe row matched, and both temporary containers and volumes were removed.
- The B2 usage checker ran against the real bucket and reported 11 versions, 5 delete markers, 3,002 bytes, and approximately 8 GiB headroom. Its lifecycle guard correctly failed closed before the approved lifecycle rule was applied. The active rule was subsequently read back and verified through the B2 API.
- `backup.sh` passed `bash -n` and `--help` checks on the VPS; the Python usage checker passed `py_compile` there. The backup script was copied only as a temporary syntax-test file and then removed. It was not run against production.
- The Garage restore lab contained no user objects. Therefore this validates metadata snapshot and volume-copy mechanics, not yet a full object-data restore with real S3 objects.

## Explicitly not done

- No production PostgreSQL dump or Garage volume backup has been run.
- No production Garage container has been started.
- No production Compose, database, Docker volume, Nginx or Remnawave resource has been changed.
- One B2 Lifecycle Rule is active for `restic/`; no rule applies to current object versions or other bucket prefixes.
- No systemd timer or cron schedule has been installed.
- Production backup password has not been created. The test password is separate and remains on the VPS.

## Official documentation

- Garage configuration and metadata snapshots: https://garagehq.deuxfleurs.fr/documentation/reference-manual/configuration/
- Garage recovery procedures: https://garagehq.deuxfleurs.fr/documentation/operations/recovering/
- Backblaze B2 S3 Lifecycle API: https://www.backblaze.com/apidocs/s3-put-lifecycle-configuration
- Backblaze B2 lifecycle rules: https://www.backblaze.com/docs/en/cloud-storage-lifecycle-rules
- Backblaze B2 + Restic guide: https://www.backblaze.com/docs/cloud-storage-integrate-restic-with-backblaze-b2
