/**
 * @file Object storage for product variant print files (STL).
 *
 * TEMPORARY until Foundry. Foundry becomes the home for model files; once it
 * can hold them, these files move there, each variant keeps a reference to a
 * Foundry model version instead, and this module, the print file columns on
 * `product_variant`, `bun print-files:upload` and the mantle-print-files
 * bucket are deleted. See plans/2026-12-10-matterforge-model-files-roadmap.md
 * (phase 1).
 *
 * The bucket is private and its endpoint is in-cluster only, so a file reaches
 * a workspace member only through mantle-api (downloadRoute.ts), which checks
 * the caller's access token; there are no presigned or signed URLs.
 *
 * Every key sits under its workspace (`<organization_id>/variants/...`), so a
 * workspace's files are one prefix and are deleted with the workspace.
 *
 * The S3 client comes from createResilientS3Client (@omnidotdev/providers):
 * keep-alive off and a request timeout that throws, so a silently dropped
 * connection can never hang a request on Bun.
 */

import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { createResilientS3Client } from "@omnidotdev/providers";

import type { S3Client } from "@aws-sdk/client-s3";

/** Content type print files are stored and served with */
export const PRINT_FILE_CONTENT_TYPE = "model/stl";

/** Connection settings for the print files bucket */
export interface PrintFileStorageConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

/** A stored print file, streamed */
interface StoredPrintFile {
  body: ReadableStream<Uint8Array>;
  /** Size in bytes, when storage reports it */
  size: number | undefined;
}

/** The print files bucket */
export interface PrintFileStorage {
  /** Whether an object exists */
  exists: (key: string) => Promise<boolean>;
  /** Store a print file, with its SHA-256 as object metadata */
  put: (key: string, body: Uint8Array, sha256: string) => Promise<void>;
  /** Stream a print file, or null when it does not exist */
  get: (key: string) => Promise<StoredPrintFile | null>;
  /** Delete one object (a no-op when it does not exist) */
  delete: (key: string) => Promise<void>;
  /** Delete every object under a prefix, returning how many were deleted */
  deleteWithPrefix: (prefix: string) => Promise<number>;
}

/** A workspace id usable as a key segment: non-empty, no slash */
const isKeySegment = (value: string): boolean =>
  value.length > 0 && !value.includes("/");

/**
 * The prefix every print file of a workspace sits under, or null for an id
 * that cannot be a key segment (no file can exist under it)
 */
export const workspacePrintFilePrefix = (
  organizationId: string,
): string | null =>
  isKeySegment(organizationId) ? `${organizationId}/` : null;

/**
 * Object key of a variant's print file:
 * `<organization_id>/variants/<variant_id>/<sha256>.stl`. Content-addressed,
 * so re-uploading the same file is a no-op and a changed file never
 * overwrites the old one before the variant points at the new one
 */
export const printFileKey = (
  organizationId: string,
  variantId: string,
  sha256: string,
): string => {
  const prefix = workspacePrintFilePrefix(organizationId);
  if (!prefix || !isKeySegment(variantId) || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("Invalid print file key segment");
  }

  return `${prefix}variants/${variantId}/${sha256}.stl`;
};

/**
 * Bucket settings from the environment, or undefined when any is missing
 * (variant print files are then disabled)
 */
export const readPrintFileStorageConfig = (
  env: Record<string, string | undefined>,
): PrintFileStorageConfig | undefined => {
  const {
    PRINT_FILES_S3_ENDPOINT: endpoint,
    PRINT_FILES_S3_BUCKET: bucket,
    PRINT_FILES_S3_ACCESS_KEY_ID: accessKeyId,
    PRINT_FILES_S3_SECRET_ACCESS_KEY: secretAccessKey,
    PRINT_FILES_S3_REGION: region,
  } = env;

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    return undefined;
  }

  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region: region || "us-east-1",
  };
};

/** Whether an S3 error is a missing object */
const isNotFound = (error: unknown): boolean => {
  const { name, $metadata } = error as {
    name?: string;
    $metadata?: { httpStatusCode?: number };
  };

  return (
    $metadata?.httpStatusCode === 404 ||
    name === "NotFound" ||
    name === "NoSuchKey"
  );
};

/** Print file storage on an S3-compatible bucket (Fractal object storage) */
export const createPrintFileStorage = (
  config: PrintFileStorageConfig,
): PrintFileStorage => {
  const { bucket } = config;

  // Built on first use, so a process that never touches a file (most
  // requests) never loads the SDK's request handler
  let client: Promise<S3Client> | undefined;
  const s3 = () => {
    client ??= createResilientS3Client({
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      // S3-compatible endpoints address buckets by path, not subdomain
      forcePathStyle: true,
    });
    return client;
  };

  return {
    exists: async (key) => {
      try {
        await (await s3()).send(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        return true;
      } catch (error) {
        if (isNotFound(error)) return false;
        throw error;
      }
    },

    put: async (key, body, sha256) => {
      await (await s3()).send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: PRINT_FILE_CONTENT_TYPE,
          ContentLength: body.byteLength,
          Metadata: { sha256 },
        }),
      );
    },

    get: async (key) => {
      try {
        const result = await (await s3()).send(
          new GetObjectCommand({ Bucket: bucket, Key: key }),
        );
        if (!result.Body) return null;

        return {
          body: result.Body.transformToWebStream() as ReadableStream<Uint8Array>,
          size: result.ContentLength,
        };
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
    },

    delete: async (key) => {
      await (await s3()).send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key }),
      );
    },

    deleteWithPrefix: async (prefix) => {
      const client = await s3();
      let deleted = 0;
      let continuationToken: string | undefined;

      do {
        const page = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
        const keys = (page.Contents ?? []).flatMap((object) =>
          object.Key ? [{ Key: object.Key }] : [],
        );

        if (keys.length > 0) {
          const result = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: keys, Quiet: true },
            }),
          );
          if (result.Errors?.length) {
            throw new Error(
              `Failed to delete ${result.Errors.length} print files`,
            );
          }
          deleted += keys.length;
        }

        continuationToken = page.IsTruncated
          ? page.NextContinuationToken
          : undefined;
      } while (continuationToken);

      return deleted;
    },
  };
};
