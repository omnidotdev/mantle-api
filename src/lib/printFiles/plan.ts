/**
 * @file Plan `bun print-files:upload`: match local `<SKU>.stl` files to a
 * workspace's variants and work out what to upload and record.
 *
 * TEMPORARY until Foundry, which becomes the home for model files. See
 * plans/2026-12-10-matterforge-model-files-roadmap.md and storage.ts.
 *
 * Pure: reading files, the database and the bucket is the script's job.
 */

import { printFileKey } from "./storage";

/** A local print file, named after the SKU it is for */
export interface LocalPrintFile {
  sku: string;
  path: string;
  fileName: string;
  sha256: string;
  sizeBytes: number;
}

/** A variant as the planner needs it */
export interface PlannerVariant {
  id: string;
  organizationId: string;
  sku: string | null;
  label: string;
  printFileKey: string | null;
  printFileSha256: string | null;
  supplierFileId: string | null;
}

/** What happens to one variant */
export interface PlannedVariant {
  variant: PlannerVariant;
  file: LocalPrintFile;
  /** `new`: no file yet; `replace`: a different file; `unchanged`: same SHA-256 */
  status: "new" | "replace" | "unchanged";
  /** Key the file is stored at */
  key: string;
  /** The supplier file id the variant ends up with */
  supplierFileId: string | null;
}

export interface PrintFilePlan {
  variants: PlannedVariant[];
  /** Local files no variant's SKU matches */
  unmatchedFiles: LocalPrintFile[];
}

/**
 * Pick one file per SKU from directory scans in order: a later directory's
 * file overrides an earlier one's (e.g. a `resized/` folder over the
 * originals). Two files for one SKU in the same directory are ambiguous and
 * throw
 */
export const pickFilesBySku = (
  scans: LocalPrintFile[][],
): { files: Map<string, LocalPrintFile>; overridden: LocalPrintFile[] } => {
  const files = new Map<string, LocalPrintFile>();
  const overridden: LocalPrintFile[] = [];

  for (const scan of scans) {
    const seen = new Map<string, LocalPrintFile>();
    for (const file of scan) {
      const twin = seen.get(file.sku);
      if (twin) {
        throw new Error(
          `Two print files for SKU ${file.sku}: ${twin.path} and ${file.path}`,
        );
      }
      seen.set(file.sku, file);

      const earlier = files.get(file.sku);
      if (earlier) overridden.push(earlier);
      files.set(file.sku, file);
    }
  }

  return { files, overridden };
};

/**
 * Supplier file ids by SKU from JSON lines (`{"sku": ..., "fileId": ...}`), a
 * later line winning. Lines that are blank, not JSON, or lack either field
 * (e.g. a failed upload logged as text) are skipped and counted
 */
export const parseSupplierFileIds = (
  text: string,
): { ids: Map<string, string>; skipped: number } => {
  const ids = new Map<string, string>();
  let skipped = 0;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const entry = JSON.parse(trimmed) as { sku?: unknown; fileId?: unknown };
      if (
        typeof entry.sku === "string" &&
        entry.sku &&
        typeof entry.fileId === "string" &&
        entry.fileId
      ) {
        ids.set(entry.sku, entry.fileId);
        continue;
      }
    } catch {
      // Not JSON, counted below
    }
    skipped++;
  }

  return { ids, skipped };
};

/**
 * Match files to variants by SKU: every variant with a file's SKU gets that
 * file (variants that share a SKU share the file). The SHA-256 makes it
 * idempotent: a variant already on the same file is `unchanged`.
 *
 * A supplier file id given for the SKU is recorded. Otherwise an unchanged
 * variant keeps its own, and a new or replaced file clears it (the supplier
 * holds the old file under that id, not this one)
 */
/**
 * The file for a variant SKU: one named for the SKU itself, else the one for
 * its longest dash-separated prefix, so per-color SKUs (`3DP-FIG-FOX-S-RED`)
 * use their design's file (`3DP-FIG-FOX-S.stl`)
 */
const fileFor = (
  sku: string,
  files: Map<string, LocalPrintFile>,
): LocalPrintFile | undefined => {
  const parts = sku.split("-");
  for (let end = parts.length; end > 1; end--) {
    const file = files.get(parts.slice(0, end).join("-"));
    if (file) return file;
  }
  return undefined;
};

export const planPrintFileUploads = ({
  files,
  variants,
  supplierFileIds = new Map(),
}: {
  files: Map<string, LocalPrintFile>;
  variants: PlannerVariant[];
  supplierFileIds?: Map<string, string>;
}): PrintFilePlan => {
  const planned: PlannedVariant[] = [];
  const matchedSkus = new Set<string>();

  for (const variant of variants) {
    const file = variant.sku ? fileFor(variant.sku, files) : undefined;
    if (!file) continue;
    matchedSkus.add(file.sku);

    const status = !variant.printFileSha256
      ? "new"
      : variant.printFileSha256 === file.sha256
        ? "unchanged"
        : "replace";

    planned.push({
      variant,
      file,
      status,
      key: printFileKey(variant.organizationId, variant.id, file.sha256),
      supplierFileId:
        supplierFileIds.get(file.sku) ??
        (status === "unchanged" ? variant.supplierFileId : null),
    });
  }

  return {
    variants: planned,
    unmatchedFiles: [...files.values()].filter(
      (file) => !matchedSkus.has(file.sku),
    ),
  };
};
