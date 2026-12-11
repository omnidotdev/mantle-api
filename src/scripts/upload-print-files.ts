/**
 * @file Upload product variant print files (STL) to Mantle's print files
 * bucket and record them on the variants.
 *
 * TEMPORARY until Foundry. Foundry becomes the home for model files; once it
 * can hold them, the files move there and this script is deleted. See
 * plans/2026-12-10-matterforge-model-files-roadmap.md (phase 1) and
 * lib/printFiles.
 *
 * Each directory is searched (recursively) for files named `<SKU>.stl`, and
 * every variant of the workspace whose SKU is that SKU, or starts with it and
 * a `-`, gets the file (the most specific file wins): `3DP-FIG-FOX-S.stl` goes
 * to `3DP-FIG-FOX-S-RED` and every other color of that size. A later directory overrides an earlier one for
 * the same SKU, so pass originals first and a folder of revised files (e.g.
 * `resized/`) after them.
 *
 * Idempotent by SHA-256: a variant already on the same file is left alone
 * (its object is re-uploaded only if missing). A changed file is uploaded
 * under a new key, recorded, and then the old object is deleted. A dry run
 * (the default) prints the plan and touches nothing; `--apply` uploads and
 * writes.
 *
 * `--supplier-file-ids <file.jsonl>` (repeatable, later wins) records the
 * manufacturing supplier's file id per SKU from JSON lines
 * `{"sku": "...", "fileId": "..."}` (the Slant 3D file id); other lines are
 * skipped. Without one, a new or changed file clears the variant's supplier
 * file id, since the supplier holds the old file under it.
 *
 * Usage:
 *   bun print-files:upload <organizationId> <dir> [<dir>...] [--supplier-file-ids <file>]... [--apply]
 *
 * Requires DATABASE_URL, and for --apply the bucket settings
 * (PRINT_FILES_S3_ENDPOINT, PRINT_FILES_S3_BUCKET, PRINT_FILES_S3_ACCESS_KEY_ID,
 * PRINT_FILES_S3_SECRET_ACCESS_KEY, optional PRINT_FILES_S3_REGION).
 */

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { and, eq, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "lib/db/schema";
import { productTable, productVariantTable } from "lib/db/schema";
import {
  parseSupplierFileIds,
  pickFilesBySku,
  planPrintFileUploads,
} from "lib/printFiles/plan";
import {
  createPrintFileStorage,
  readPrintFileStorageConfig,
} from "lib/printFiles/storage";

import type { LocalPrintFile, PlannedVariant } from "lib/printFiles/plan";

const USAGE =
  "Usage: bun print-files:upload <organizationId> <dir> [<dir>...] [--supplier-file-ids <file>]... [--apply]";

// -- CLI args -----------------------------------------------------------------

const positional: string[] = [];
const supplierIdFiles: string[] = [];
let shouldApply = false;

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]!;
  if (arg === "--apply") shouldApply = true;
  else if (arg === "--supplier-file-ids") {
    const file = argv[++i];
    if (!file) {
      console.error(USAGE);
      process.exit(1);
    }
    supplierIdFiles.push(file);
  } else if (arg.startsWith("--")) {
    console.error(`Unknown option ${arg}\n${USAGE}`);
    process.exit(1);
  } else positional.push(arg);
}

const [organizationId, ...directories] = positional;
if (!organizationId || directories.length === 0) {
  console.error(USAGE);
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const storageConfig = readPrintFileStorageConfig(process.env);
if (shouldApply && !storageConfig) {
  console.error(
    "--apply needs the print files bucket: set PRINT_FILES_S3_ENDPOINT, PRINT_FILES_S3_BUCKET, PRINT_FILES_S3_ACCESS_KEY_ID and PRINT_FILES_S3_SECRET_ACCESS_KEY",
  );
  process.exit(1);
}

// -- Helpers ------------------------------------------------------------------

const sha256Of = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** Every `*.stl` under a directory, named after its SKU */
const scanDirectory = (directory: string): LocalPrintFile[] => {
  const root = resolve(directory);
  if (!statSync(root).isDirectory()) {
    throw new Error(`${directory} is not a directory`);
  }

  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((relative) => relative.toLowerCase().endsWith(".stl"))
    .map((relative) => join(root, relative))
    .filter((path) => statSync(path).isFile())
    .sort()
    .map((path) => {
      const bytes = readFileSync(path);
      const fileName = basename(path);
      return {
        sku: fileName.slice(0, -".stl".length),
        path,
        fileName,
        sha256: sha256Of(bytes),
        sizeBytes: bytes.byteLength,
      };
    });
};

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;

const describePlanned = (p: PlannedVariant): string =>
  `${p.status.toUpperCase().padEnd(9)} ${p.file.sku.padEnd(28)} ${p.variant.label} (${p.variant.id}) <- ${p.file.path} [${formatBytes(p.file.sizeBytes)}, sha256 ${p.file.sha256.slice(0, 12)}]${
    p.supplierFileId !== p.variant.supplierFileId
      ? ` supplier file id ${p.variant.supplierFileId ?? "none"} -> ${p.supplierFileId ?? "none"}`
      : ""
  }`;

// -- Main ---------------------------------------------------------------------

const pgPool = new Pool({ connectionString: databaseUrl });
const db = drizzle({ client: pgPool, schema, casing: "snake_case" });

const main = async () => {
  console.info(
    `${shouldApply ? "Applying" : "Dry run"}: print files for workspace ${organizationId}\n`,
  );

  const { files, overridden } = pickFilesBySku(directories.map(scanDirectory));
  for (const file of overridden) {
    console.info(
      `OVERRIDDEN ${file.sku}: ${file.path} (a later directory wins)`,
    );
  }

  const supplierFileIds = new Map<string, string>();
  for (const path of supplierIdFiles) {
    const { ids, skipped } = parseSupplierFileIds(readFileSync(path, "utf8"));
    for (const [sku, id] of ids) supplierFileIds.set(sku, id);
    console.info(
      `Supplier file ids: ${ids.size} from ${path}${skipped ? ` (${skipped} line(s) skipped)` : ""}`,
    );
  }

  const variants = (
    await db
      .select({
        id: productVariantTable.id,
        organizationId: productVariantTable.organizationId,
        sku: productVariantTable.sku,
        options: productVariantTable.options,
        productName: productTable.name,
        printFileKey: productVariantTable.printFileKey,
        printFileSha256: productVariantTable.printFileSha256,
        supplierFileId: productVariantTable.supplierFileId,
      })
      .from(productVariantTable)
      .innerJoin(
        productTable,
        eq(productTable.id, productVariantTable.productId),
      )
      .where(
        and(
          eq(productVariantTable.organizationId, organizationId),
          isNotNull(productVariantTable.sku),
        ),
      )
      .orderBy(productVariantTable.sku, productVariantTable.position)
  ).map((v) => ({
    ...v,
    label: [v.productName, ...Object.values(v.options)].join(" / "),
  }));

  const plan = planPrintFileUploads({ files, variants, supplierFileIds });

  for (const file of plan.unmatchedFiles) {
    console.info(`NO VARIANT ${file.sku}: ${file.path}`);
  }
  for (const sku of supplierFileIds.keys()) {
    if (!files.has(sku)) {
      console.info(
        `NO FILE    ${sku}: supplier file id given but no ${sku}.stl`,
      );
    }
  }
  console.info("");

  const counts = { new: 0, replace: 0, unchanged: 0, failed: 0 };
  const storage = storageConfig ? createPrintFileStorage(storageConfig) : null;

  for (const planned of plan.variants) {
    console.info(describePlanned(planned));
    counts[planned.status]++;
    if (!shouldApply || !storage) continue;

    const { variant, file, key } = planned;
    try {
      if (!(await storage.exists(key))) {
        await storage.put(key, readFileSync(file.path), file.sha256);
      }

      if (planned.status !== "unchanged") {
        const now = new Date().toISOString();
        await db
          .update(productVariantTable)
          .set({
            printFileKey: key,
            printFileSha256: file.sha256,
            printFileSizeBytes: file.sizeBytes,
            printFileName: file.fileName,
            printFileUploadedAt: now,
            supplierFileId: planned.supplierFileId,
            updatedAt: now,
          })
          .where(
            and(
              eq(productVariantTable.id, variant.id),
              eq(productVariantTable.organizationId, organizationId),
            ),
          );

        // Only once the variant points at the new file
        if (variant.printFileKey && variant.printFileKey !== key) {
          await storage.delete(variant.printFileKey);
        }
      } else if (planned.supplierFileId !== variant.supplierFileId) {
        await db
          .update(productVariantTable)
          .set({
            supplierFileId: planned.supplierFileId,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(productVariantTable.id, variant.id),
              eq(productVariantTable.organizationId, organizationId),
            ),
          );
      }
    } catch (err) {
      console.error(
        `  FAILED ${file.sku} (${variant.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
      counts.failed++;
    }
  }

  const withoutFile = variants.length - plan.variants.length;

  console.info("\n--- Summary ---");
  console.info(
    `${files.size} file(s), ${plan.variants.length} variant(s) matched: ${counts.new} new, ${counts.replace} replaced, ${counts.unchanged} unchanged, ${counts.failed} failed. ${plan.unmatchedFiles.length} file(s) matched no variant; ${withoutFile} variant(s) with a SKU have no file.`,
  );
  if (!shouldApply)
    console.info("Dry run: nothing uploaded or written. Re-run with --apply.");

  await pgPool.end();
  if (counts.failed > 0) process.exit(1);
};

main().catch(async (err) => {
  console.error(
    `Upload failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  await pgPool.end();
  process.exit(1);
});
