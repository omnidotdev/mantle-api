/**
 * Checking orders before their commissions are approved: an order refunded
 * or cancelled during its hold must not earn, even when no Etsy export
 * covering it was imported since. With Etsy connected, each order due is
 * looked up in Etsy itself; otherwise (or for a receipt Etsy does not have)
 * the order synced from Etsy, when Mantle has one, decides
 */

import { sql } from "drizzle-orm";

import { getProvider } from "lib/channels";
import { receiptState } from "lib/channels/etsy/orders";
import { loadConnections, refreshConnection } from "lib/channels/store";
import { loadSyncedOrders } from "./store";

import type { EtsyReceiptState } from "lib/channels/etsy/orders";
import type { ChannelDb } from "lib/channels/store";

/**
 * An order's state for approval: `unverified` when it could not be checked
 * (Etsy unreachable), so its commission waits for the next run
 */
export type OrderState = EtsyReceiptState | "unverified";

/** Check orders by Etsy order id; never throws */
export type CheckOrders = (
  db: ChannelDb,
  organizationId: string,
  externalOrderIds: string[],
) => Promise<Map<string, OrderState>>;

/**
 * Order ids of a program's counted conversions whose pending commission is
 * past its hold as of `asOf`: Etsy orders, which are checked before
 * approval, and orders on channels that report their own refunds and
 * cancels as events (Omni invoices, Halo orders), which need no check
 */
export const dueOrderIds = async (
  db: ChannelDb,
  organizationId: string,
  programId: string,
  asOf: string,
): Promise<{ etsy: string[]; reported: string[] }> => {
  const result = await db.execute(
    sql`SELECT DISTINCT v.external_order_id, v.channel
          FROM conversion v
          JOIN commission c ON c.conversion_id = v.id AND c.status = 'pending'
          JOIN partner_program prog ON prog.id = v.program_id
         WHERE v.organization_id = ${organizationId}
           AND v.program_id = ${programId}
           AND v.state = 'counted'
           AND v.occurred_on + prog.hold_days <= ${asOf}::date`,
  );

  const ids = (etsy: boolean) =>
    result.rows
      .filter((row) => (row.channel === "etsy") === etsy)
      .map((row) => String(row.external_order_id));

  return { etsy: ids(true), reported: ids(false) };
};

/** An order's state from the copy synced from Etsy; fine when there is none */
const syncedState = (
  synced: { status: string; etsyStatus: string | null } | undefined,
): EtsyReceiptState => {
  const etsyStatus = synced?.etsyStatus?.toLowerCase();

  if (etsyStatus === "fully refunded") return "refunded";
  if (etsyStatus === "partially refunded") return "partially_refunded";
  if (synced?.status === "cancelled") return "cancelled";
  return "ok";
};

/**
 * The default check: each order as Etsy reports it now when the workspace
 * has Etsy connected, else as last synced. An order Etsy could not be asked
 * about is unverified
 */
export const checkSyncedOrders: CheckOrders = async (
  db,
  organizationId,
  externalOrderIds,
) => {
  const states = new Map<string, OrderState>();

  try {
    const synced = await db.transaction((tx) =>
      loadSyncedOrders(tx, organizationId, externalOrderIds),
    );
    const provider = getProvider("etsy");
    const [connection] = process.env.ETSY_API_KEY
      ? await loadConnections(db, organizationId, "etsy")
      : [];

    if (!connection || !provider) {
      for (const id of externalOrderIds)
        states.set(id, syncedState(synced.get(id)));
      return states;
    }

    const auth = await refreshConnection(db, provider, connection);
    for (const id of externalOrderIds) {
      try {
        states.set(
          id,
          (await receiptState(auth, id)) ?? syncedState(synced.get(id)),
        );
      } catch {
        states.set(id, "unverified");
      }
    }
  } catch {
    // Unchecked orders stay unverified and wait for the next run
  }

  const unverified = externalOrderIds.filter(
    (id) => (states.get(id) ?? "unverified") === "unverified",
  ).length;
  if (unverified)
    console.warn(
      `[partners] ${organizationId}: ${unverified} orders could not be checked with Etsy, their commissions wait for the next run`,
    );

  return states;
};
