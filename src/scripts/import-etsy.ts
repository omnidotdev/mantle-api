/**
 * @file Reconcile Etsy listings into Mantle (Etsy to Mantle).
 *
 * Pulls every active listing and its inventory, and plans the upsert: the
 * Etsy listing id (on the product's external link) is the identity, variants
 * come from the inventory with their real SKUs, and Etsy-only listing fields
 * (search title, tags, materials, taxonomy, shipping profile, ...) go on the
 * link. A product name someone already shortened and every cost are kept.
 *
 * Read-only against Etsy. A dry run (the default) prints the diff and writes
 * nothing to the catalog; `--apply` writes it. A refreshed OAuth token is
 * saved either way.
 *
 * Usage:
 *   bun import:etsy <organizationId>
 *   bun import:etsy <organizationId> --apply
 *
 * Requires DATABASE_URL, ETSY_API_KEY (`keystring:shared_secret`) and the
 * workspace's Etsy connection (`bun channel:connect <organizationId> etsy`):
 * Etsy serves listing inventory only with OAuth.
 */

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { getProvider } from "lib/channels";
import { formatReconcilePlan } from "lib/channels/diffTable";
import { describeError } from "lib/channels/errors";
import { planReconcile } from "lib/channels/reconcile";
import {
  applyReconcilePlan,
  loadConnections,
  loadForeignLinks,
  loadLinkedProducts,
  loadSkuOwners,
  refreshConnection,
} from "lib/channels/store";
import * as schema from "lib/db/schema";

const PROVIDER = "etsy";

// -- CLI args -----------------------------------------------------------------

const args = process.argv.slice(2);
const organizationId = args.find((a) => !a.startsWith("--"));
const shouldApply = args.includes("--apply");

if (!organizationId) {
  console.error("Usage: bun import:etsy <organizationId> [--apply]");
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

// -- Main ---------------------------------------------------------------------

const pgPool = new Pool({ connectionString: databaseUrl });
const db = drizzle({ client: pgPool, schema, casing: "snake_case" });

const main = async () => {
  const provider = getProvider(PROVIDER)!;

  const [connection] = await loadConnections(db, organizationId, PROVIDER);
  if (!connection) {
    throw new Error(
      `No active Etsy connection for this workspace; run bun channel:connect ${organizationId} etsy first`,
    );
  }
  const auth = await refreshConnection(db, provider, connection);

  console.info(
    `${shouldApply ? "Applying" : "Dry run"}: Etsy shop ${auth.externalShopId} into workspace ${organizationId}\n`,
  );

  const listings = await provider.listListings(auth);
  const linked = await loadLinkedProducts(db, organizationId, PROVIDER);
  const foreign = await loadForeignLinks(
    db,
    organizationId,
    PROVIDER,
    listings.map((l) => l.externalId),
  );
  const skuOwners = await loadSkuOwners(db, organizationId);

  const counts = { create: 0, update: 0, unchanged: 0, skipped: 0, failed: 0 };

  for (const listing of listings) {
    if (foreign.has(listing.externalId)) {
      console.info(
        `SKIP  ${listing.title} (${listing.externalId}): linked in another workspace\n`,
      );
      counts.skipped++;
      continue;
    }

    try {
      const inventory = await provider.getInventory(auth, listing.externalId);
      const plan = planReconcile({
        organizationId,
        provider: PROVIDER,
        listing,
        inventory,
        existing: linked.get(listing.externalId) ?? null,
        skuOwners,
      });

      console.info(`${formatReconcilePlan(plan)}\n`);
      counts[plan.action]++;

      if (shouldApply && plan.action !== "unchanged") {
        const productId = await applyReconcilePlan(
          db,
          organizationId,
          PROVIDER,
          plan,
        );
        if (typeof plan.product.sku === "string") {
          skuOwners.set(plan.product.sku, productId);
        }
      }
    } catch (err) {
      console.error(
        `FAIL  ${listing.title} (${listing.externalId}): ${describeError(err)}\n`,
      );
      counts.failed++;
    }
  }

  const missing = [...linked.keys()].filter(
    (id) => !listings.some((l) => l.externalId === id),
  );
  for (const id of missing) {
    console.info(
      `NOT ACTIVE ON ETSY  ${linked.get(id)!.product.name} (${id}): left as is`,
    );
  }

  console.info("\n--- Summary ---");
  console.info(
    `${listings.length} listing(s): ${counts.create} to create, ${counts.update} to update, ${counts.unchanged} unchanged, ${counts.skipped} skipped, ${counts.failed} failed`,
  );
  if (!shouldApply)
    console.info("Dry run: nothing written. Re-run with --apply to write.");

  await pgPool.end();
  if (counts.failed > 0) process.exit(1);
};

main().catch(async (err) => {
  console.error(`Import failed: ${describeError(err)}`);
  await pgPool.end();
  process.exit(1);
});
