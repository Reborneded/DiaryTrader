#!/usr/bin/env python3
"""Read-only Backblaze B2 storage usage check, including hidden object versions."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

DEFAULT_ENDPOINT = "https://s3.eu-central-003.backblazeb2.com"
DEFAULT_REGION = "eu-central-003"
DEFAULT_BUCKET = "diarytrader-backup"
DEFAULT_MAX_BYTES = 8 * 1024**3


def read_application_key(path: Path) -> tuple[str, str]:
    fields: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        key, separator, value = raw_line.partition(":")
        if not separator or not key.strip() or not value.strip():
            raise ValueError("credential file format is invalid")
        fields[key.strip()] = value.strip()

    if not {"keyID", "applicationKey"}.issubset(fields):
        raise ValueError("credential file is missing required labels")

    access_key = fields["keyID"]
    secret_key = fields["applicationKey"]
    if any(ord(char) < 32 or ord(char) == 127 for char in access_key + secret_key):
        raise ValueError("credential values contain control characters")
    return access_key, secret_key


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--key-file", type=Path, default=Path("/root/bb_key.txt"))
    parser.add_argument("--bucket", default=DEFAULT_BUCKET)
    parser.add_argument("--endpoint", default=DEFAULT_ENDPOINT)
    parser.add_argument("--region", default=DEFAULT_REGION)
    parser.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    parser.add_argument("--require-lifecycle", action="store_true", help="require restic/ noncurrent expiry <=1 day and incomplete multipart abort <=3 days")
    args = parser.parse_args()

    if args.max_bytes <= 0:
        parser.error("--max-bytes must be positive")

    try:
        access_key, secret_key = read_application_key(args.key_file)
        client = boto3.client(
            "s3",
            endpoint_url=args.endpoint,
            region_name=args.region,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            config=Config(s3={"addressing_style": "path"}),
        )

        versions_count = 0
        delete_markers_count = 0
        stored_bytes = 0
        paginator = client.get_paginator("list_object_versions")
        for page in paginator.paginate(Bucket=args.bucket):
            versions = page.get("Versions", [])
            markers = page.get("DeleteMarkers", [])
            versions_count += len(versions)
            delete_markers_count += len(markers)
            stored_bytes += sum(int(item.get("Size", 0)) for item in versions)

        if args.require_lifecycle:
            try:
                lifecycle = client.get_bucket_lifecycle_configuration(Bucket=args.bucket)
            except ClientError as error:
                code = error.response.get("Error", {}).get("Code", "")
                if code == "NoSuchLifecycleConfiguration":
                    print("LIFECYCLE_GUARD_FAILED: no lifecycle rules are configured", file=sys.stderr)
                    return 3
                raise

            valid_noncurrent_rule = False
            valid_multipart_rule = False
            for rule in lifecycle.get("Rules", []):
                rule_filter = rule.get("Filter", {})
                prefix = rule_filter.get("Prefix", rule.get("Prefix", ""))
                if rule.get("Status") != "Enabled" or prefix != "restic/":
                    continue
                noncurrent_days = rule.get("NoncurrentVersionExpiration", {}).get("NoncurrentDays")
                multipart_days = rule.get("AbortIncompleteMultipartUpload", {}).get("DaysAfterInitiation")
                if noncurrent_days is not None and int(noncurrent_days) <= 1:
                    valid_noncurrent_rule = True
                if multipart_days is not None and int(multipart_days) <= 3:
                    valid_multipart_rule = True

            if not valid_noncurrent_rule or not valid_multipart_rule:
                print("LIFECYCLE_GUARD_FAILED: enabled restic/ rules must expire noncurrent versions within one day and abort incomplete uploads within three days", file=sys.stderr)
                return 3
            print("LIFECYCLE_GUARD_OK")

        headroom = max(0, args.max_bytes - stored_bytes)
        print(f"Bucket: {args.bucket}")
        print(f"Object versions: {versions_count}")
        print(f"Delete markers: {delete_markers_count}")
        print(f"Stored bytes (all versions): {stored_bytes}")
        print(f"Safety ceiling bytes: {args.max_bytes}")
        print(f"Remaining headroom bytes: {headroom}")
        if stored_bytes >= args.max_bytes:
            print("CAPACITY_GUARD_FAILED: safety ceiling reached", file=sys.stderr)
            return 2
        print("CAPACITY_GUARD_OK")
        return 0
    except (OSError, ValueError, BotoCoreError, ClientError) as error:
        print(f"CAPACITY_CHECK_ERROR: {type(error).__name__}: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
