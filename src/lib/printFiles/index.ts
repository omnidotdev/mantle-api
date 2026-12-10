/**
 * @file Variant print files (STL), TEMPORARY until Foundry.
 *
 * Foundry becomes the home for model files; once it can hold them, this
 * module and the mantle-print-files bucket are deleted and each variant keeps
 * a reference to a Foundry model version instead. See
 * plans/2026-12-10-matterforge-model-files-roadmap.md (phase 1).
 *
 * The storage lives on a mutable holder rather than a bare constant so the
 * test suite can exercise both the configured and unconfigured paths
 * in-process
 */

import {
  PRINT_FILES_S3_ACCESS_KEY_ID,
  PRINT_FILES_S3_BUCKET,
  PRINT_FILES_S3_ENDPOINT,
  PRINT_FILES_S3_REGION,
  PRINT_FILES_S3_SECRET_ACCESS_KEY,
} from "lib/config/env.config";
import {
  createPrintFileStorage,
  readPrintFileStorageConfig,
  workspacePrintFilePrefix,
} from "./storage";

import type { PrintFileStorage } from "./storage";

const config = readPrintFileStorageConfig({
  PRINT_FILES_S3_ENDPOINT,
  PRINT_FILES_S3_BUCKET,
  PRINT_FILES_S3_ACCESS_KEY_ID,
  PRINT_FILES_S3_SECRET_ACCESS_KEY,
  PRINT_FILES_S3_REGION,
});

/** The print files bucket, undefined when variant print files are disabled */
export const printFiles: { storage: PrintFileStorage | undefined } = {
  storage: config ? createPrintFileStorage(config) : undefined,
};

/**
 * Delete every print file of a deleted workspace. Returns how many were
 * deleted (0 when print files are disabled)
 */
export const deleteWorkspacePrintFiles = async (
  organizationId: string,
  storage: PrintFileStorage | undefined = printFiles.storage,
): Promise<number> => {
  const prefix = workspacePrintFilePrefix(organizationId);
  if (!storage || !prefix) return 0;

  return storage.deleteWithPrefix(prefix);
};
