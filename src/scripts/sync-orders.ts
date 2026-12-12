/**
 * @file Pull a workspace's paid orders from its connected sales channels.
 *
 * The server does this every 5 minutes on its own (lib/channels/orderPoller);
 * run it by hand to backfill or to check what a pull would store. Orders are
 * stored idempotently, so a run never duplicates one, and
 * `mantle.order.created` is emitted only for orders it inserts.
 *
 * A dry run (the default) prints what would be stored and writes nothing,
 * except refreshed OAuth tokens; `--apply` writes it. Shipping addresses and
 * buyer names are never printed.
 *
 * Usage:
 *   bun sync:orders <organizationId>
 *   bun sync:orders <organizationId> --apply
 */

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { renderTable } from "lib/channels/diffTable";
import { describeError } from "lib/channels/errors";
import { syncOrders } from "lib/channels/orders";
import * as schema from "lib/db/schema";

const args = process.argv.slice(2);
const organizationId = args.find((a) => !a.startsWith("--"));
const shouldApply = args.includes("--apply");

if (!organizationId) {
  console.error("Usage: bun sync:orders <organizationId> [--apply]");
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const pgPool = new Pool({ connectionString: databaseUrl });
const db = drizzle({ client: pgPool, schema, casing: "snake_case" });

const main = async () => {
  console.info(
    `${shouldApply ? "Applying" : "Dry run"}: workspace ${organizationId}\n`,
  );

  const { actions, failures } = await syncOrders(db, organizationId, {
    apply: shouldApply,
  });

  if (actions.length > 0) {
    console.info(
      renderTable(
        ["Channel", "Order", "Status", "Lines", "Action", "Unmatched SKUs"],
        actions.map((a) => [
          a.provider,
          a.externalId,
          a.status,
          String(a.lineCount),
          a.reason ? `${a.action} (${a.reason})` : a.action,
          a.unresolvedSkus.join(", ") || "-",
        ]),
      ),
    );
    console.info("");
  }

  for (const { provider, error } of failures) {
    console.error(`FAIL  ${provider}: ${error}`);
  }

  const count = (action: string) =>
    actions.filter((a) => a.action === action).length;
  console.info(
    `--- Summary ---\n  ${count("insert")} new, ${count("update")} to update, ${count("unchanged")} unchanged, ${count("skip")} skipped, ${failures.length} channel(s) failed`,
  );
  if (!shouldApply) {
    console.info("Dry run: nothing written. Re-run with --apply to write.");
  }

  if (failures.length > 0) process.exitCode = 1;
};

main()
  .catch((err) => {
    console.error(`Sync failed: ${describeError(err)}`);
    process.exitCode = 1;
  })
  .finally(() => pgPool.end());
