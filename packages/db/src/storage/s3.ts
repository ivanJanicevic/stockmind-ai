// The S3 client for document storage (plan D4: MinIO locally, the same S3 API
// on a cloud later). Defaults are the docker-compose.yml dev values, for local
// dev only; the app logs in as the MinIO user that may only put and get
// objects (docker/minio/init.sh). Region, KMS and residency are E05.

import { S3Client } from '@aws-sdk/client-s3';

export const DEV_S3_ENDPOINT = 'http://localhost:9000';
export const DEV_S3_BUCKET = 'stockmind-documents';
export const DEV_S3_APP_ACCESS_KEY = 'stockmind-app';
export const DEV_S3_APP_SECRET_KEY = 'stockmind-app-secret';

export interface Storage {
  client: S3Client;
  bucket: string;
}

export function createStorage(env: NodeJS.ProcessEnv = process.env): Storage {
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT ?? DEV_S3_ENDPOINT,
    region: env.S3_REGION ?? 'us-east-1', // MinIO's default; the real region is E05
    forcePathStyle: true, // MinIO serves buckets by path, not by subdomain
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY_ID ?? DEV_S3_APP_ACCESS_KEY,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? DEV_S3_APP_SECRET_KEY,
    },
  });
  return { client, bucket: env.S3_BUCKET ?? DEV_S3_BUCKET };
}

let shared: Storage | undefined;

// One client per process, created on first use.
export const storage = (): Storage => (shared ??= createStorage());
