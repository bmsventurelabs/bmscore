/**
 * S3 access for tenant files (plan.md §19).
 *
 * Bytes live in S3, PostgreSQL holds only metadata (line 851). The bucket is always
 * taken from the tenant's own runtime and never from a caller — with a bucket per
 * tenant, that single rule is what makes cross-tenant file access impossible rather
 * than merely forbidden (plan.md line 2085).
 *
 * Uploads and downloads both go through presigned URLs so bytes never transit the API
 * task (lines 868-878).
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NotFoundError, optionalEnv } from '@bmscore/shared';

/** Presigned URL lifetime. Long enough for a large upload on a slow link, no longer. */
const DEFAULT_UPLOAD_TTL_SECONDS = 900;
const DEFAULT_DOWNLOAD_TTL_SECONDS = 300;

export interface ObjectMetadata {
  sizeBytes: number;
  contentType: string | null;
  checksum: string | null;
}

/** The storage operations FileService needs; swapped for a fake in tests. */
export interface ObjectStore {
  presignUpload(bucket: string, key: string, contentType: string | undefined): Promise<string>;
  presignDownload(bucket: string, key: string, fileName: string): Promise<string>;
  head(bucket: string, key: string): Promise<ObjectMetadata | null>;
  remove(bucket: string, key: string): Promise<void>;
}

export interface S3ObjectStoreOptions {
  client?: S3Client;
  region?: string;
  uploadTtlSeconds?: number;
  downloadTtlSeconds?: number;
}

export class S3ObjectStore implements ObjectStore {
  private readonly client: S3Client;
  private readonly uploadTtl: number;
  private readonly downloadTtl: number;

  constructor(options: S3ObjectStoreOptions = {}) {
    this.client =
      options.client ??
      new S3Client({ region: options.region ?? optionalEnv('AWS_REGION', 'af-south-1') });
    this.uploadTtl = options.uploadTtlSeconds ?? DEFAULT_UPLOAD_TTL_SECONDS;
    this.downloadTtl = options.downloadTtlSeconds ?? DEFAULT_DOWNLOAD_TTL_SECONDS;
  }

  /**
   * The signature covers `ContentType`, so the browser's PUT must send the same header
   * it declared. That is deliberate: it stops a caller from requesting a URL for a
   * harmless type and then storing something else under it.
   */
  async presignUpload(
    bucket: string,
    key: string,
    contentType: string | undefined,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }),
      { expiresIn: this.uploadTtl },
    );
  }

  async presignDownload(bucket: string, key: string, fileName: string): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        // Serve under the name the user uploaded, not the generated key.
        ResponseContentDisposition: `attachment; filename="${sanitiseHeaderValue(fileName)}"`,
      }),
      { expiresIn: this.downloadTtl },
    );
  }

  async head(bucket: string, key: string): Promise<ObjectMetadata | null> {
    try {
      const result = await this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return {
        sizeBytes: result.ContentLength ?? 0,
        contentType: result.ContentType ?? null,
        checksum: result.ETag?.replaceAll('"', '') ?? null,
      };
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async remove(bucket: string, key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }
}

function isNotFound(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return name === 'NotFound' || name === 'NoSuchKey' || status === 404;
}

/** Strips CR/LF and quotes so a filename cannot forge a response header. */
function sanitiseHeaderValue(value: string): string {
  return value.replace(/[\r\n"\\]/g, '_');
}

export { NotFoundError };
