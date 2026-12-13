/**
 * @file Create and update a workspace's products and variants from a JSON
 * manifest: the catalog as code (see lib/productImport/manifest for the
 * format).
 *
 * Products are matched by SKU and variants by their options. Only what the
 * manifest sets is written, so fields edited in the app and left out of the
 * manifest stay; nothing is deleted. A listing template is named, and every
 * product must fill its placeholders. The whole manifest is written in one
 * transaction, and not at all when any product has an error.
 *
 * A dry run (the default) prints the plan and writes nothing; `--apply`
 * writes it. Exits 1 when the manifest or any product has an error. Push new
 * products to their channels afterwards with `bun sync:channels`.
 *
 * Usage:
 *   bun import:products <organizationId> <manifest.json> [--apply]
 *
 * Requires DATABASE_URL.
 */

import { readFileSync } from "node:fs";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { formatProductImportPlan } from "lib/channels/diffTable";
import * as schema from "lib/db/schema";
import {
  ManifestError,
  parseProductManifest,
} from "lib/productImport/manifest";
import { planProductImport } from "lib/productImport/plan";
import { applyProductImport, loadImportState } from "lib/productImport/store";

const USAGE =
  "Usage: bun import:products <organizationId> <manifest.json> [--apply]";

// -- CLI args -----------------------------------------------------------------

const args = process.argv.slice(2);
const shouldApply = args.includes("--apply");
const unknown = args.filter((arg) => arg.startsWith("--") && arg !== "--apply");
const [organizationId, manifestPath] = args.filter(
  (arg) => !arg.startsWith("--"),
);

if (unknown.length > 0 || !organizationId || !manifestPath) {
  console.error(
    unknown.length > 0 ? `Unknown option ${unknown[0]}\n${USAGE}` : USAGE,
  );
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

// -- Manifest -----------------------------------------------------------------

let manifest: ReturnType<typeof parseProductManifest>;
try {
  manifest = parseProductManifest(
    JSON.parse(readFileSync(manifestPath, "utf8")),
  );
} catch (error) {
  console.error(
    error instanceof ManifestError || error instanceof SyntaxError
      ? error.message
      : error,
  );
  process.exit(1);
}

// -- Plan and apply -----------------------------------------------------------

const pool = new Pool({ connectionString: databaseUrl });
const db = drizzle({ client: pool, schema, casing: "snake_case" });

try {
  const state = await loadImportState(
    db,
    organizationId,
    manifest.map((product) => product.sku),
  );
  const plans = planProductImport({ organizationId, manifest, ...state });

  for (const plan of plans) console.info(`${formatProductImportPlan(plan)}\n`);

  const count = (action: string) =>
    plans.filter((plan) => plan.action === action).length;
  const failed = plans.filter((plan) => plan.errors.length > 0).length;
  console.info(
    `${count("create")} to create, ${count("update")} to update, ${count("unchanged")} unchanged, ${failed} with errors`,
  );

  if (failed > 0) {
    console.error("Fix the errors above; nothing was written");
    process.exitCode = 1;
  } else if (!shouldApply) {
    console.info(
      "Dry run: nothing written. Run again with --apply to write it",
    );
  } else {
    await applyProductImport(db, organizationId, plans);
    console.info("Applied");
  }
} finally {
  await pool.end();
}
