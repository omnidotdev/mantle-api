import { CHANNEL_ORDER_SYNC_DISABLED } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import { syncOrders, workspacesWithOrderChannels } from "./orders";

/** How often connected channels are checked for new orders */
const INTERVAL_MS = 5 * 60 * 1000;

let running = false;

/** One pass over every workspace with an order channel; never throws */
const syncAll = async () => {
  if (running) return;
  running = true;
  try {
    for (const organizationId of await workspacesWithOrderChannels(dbPool)) {
      try {
        const { actions, failures } = await syncOrders(dbPool, organizationId);
        const inserted = actions.filter((a) => a.action === "insert").length;
        const updated = actions.filter((a) => a.action === "update").length;
        const unresolved = [
          ...new Set(actions.flatMap((a) => a.unresolvedSkus)),
        ];

        if (inserted > 0 || updated > 0) {
          // biome-ignore lint/suspicious/noConsole: background job observability
          console.log(
            `[orders] ${organizationId}: ${inserted} new, ${updated} updated`,
          );
        }
        // SKUs only: an order's address and buyer are never logged
        if (unresolved.length > 0) {
          console.warn(
            `[orders] ${organizationId}: no single variant holds SKU ${unresolved.join(", ")}`,
          );
        }
        for (const { provider, cause } of failures) {
          console.warn(
            `[orders] ${organizationId}: ${provider} sync failed (${describeError(cause)})`,
          );
        }
      } catch (err) {
        console.warn(
          `[orders] ${organizationId}: sync failed (${describeError(err)})`,
        );
      }
    }
  } catch (err) {
    console.warn(
      `[orders] could not list order channels (${describeError(err)})`,
    );
  } finally {
    running = false;
  }
};

/**
 * Pull new channel orders in the background for as long as the server runs
 * (channels like Etsy have no order webhooks). Off without `ETSY_API_KEY`, or
 * with `CHANNEL_ORDER_SYNC_DISABLED=true`; every replica may poll, since
 * storing an order is idempotent and only the insert that lands emits
 */
export const startOrderPoller = () => {
  if (!process.env.ETSY_API_KEY || CHANNEL_ORDER_SYNC_DISABLED) return null;

  const timer = setInterval(syncAll, INTERVAL_MS);
  timer.unref?.();
  return timer;
};
