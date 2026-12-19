/**
 * Private S3-compatible object storage for trade screenshots (MinIO, Garage, etc.).
 * Objects are never public; callers must first resolve trade ownership through RLS.
 */
import { Client } from 'minio';
import type { ObjectStorageConfig } from '../config/env';

export function createObjectStorage(config: ObjectStorageConfig): Client {
  return new Client({
    endPoint: config.endpoint,
    port: config.port,
    useSSL: config.useSsl,
    accessKey: config.accessKey,
    secretKey: config.secretKey,
    region: config.region,
  });
}

export async function assertObjectStorageBucket(client: Client, bucket: string): Promise<void> {
  const exists = await client.bucketExists(bucket);
  if (!exists) throw new Error('Configured private object-storage bucket does not exist');
}

export async function putPrivateJpeg(client: Client, bucket: string, key: string, data: Buffer): Promise<void> {
  await client.putObject(bucket, key, data, data.length, {
    'Content-Type': 'image/jpeg',
    'Cache-Control': 'private, no-store',
  });
}

export async function deletePrivateObject(client: Client, bucket: string, key: string): Promise<void> {
  await client.removeObject(bucket, key);
}

export async function createPrivateReadUrl(client: Client, bucket: string, key: string): Promise<string> {
  return client.presignedGetObject(bucket, key, 3600);
}
