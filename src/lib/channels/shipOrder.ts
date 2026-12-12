import { and, eq } from "drizzle-orm";

import { getProvider } from "lib/channels";
import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { channelOrderTable } from "lib/db/schema/channelOrder.table";
import { refreshConnection } from "./store";

import type { SelectChannelOrder } from "lib/db/schema/channelOrder.table";
import type { ChannelDb } from "./store";
import type { ChannelShipment } from "./types";

/** An order that cannot be marked shipped, with a message safe to show */
export class ShipOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShipOrderError";
  }
}

/** The order's workspace and state, or undefined when there is none */
export const loadOrder = async (
  db: ChannelDb,
  channelOrderId: string,
): Promise<SelectChannelOrder | undefined> =>
  (
    await db
      .select()
      .from(channelOrderTable)
      .where(eq(channelOrderTable.id, channelOrderId))
  )[0];

/**
 * Record a shipment on the channel (which notifies the buyer), then mark the
 * order shipped with its carrier and tracking number. Marking it again with
 * the same tracking number is a no-op; a different one is sent to the channel
 * and replaces the stored tracking. Authorization is the caller's job
 */
export const shipOrder = async (
  db: ChannelDb,
  order: SelectChannelOrder,
  shipment: ChannelShipment,
): Promise<void> => {
  if (
    order.status === "shipped" &&
    order.trackingNumber === shipment.trackingNumber
  ) {
    return;
  }
  if (order.status === "cancelled") {
    throw new ShipOrderError("A cancelled order cannot be marked shipped");
  }

  const provider = getProvider(order.provider);
  if (!provider?.markShipped) {
    throw new ShipOrderError(
      `Orders from ${order.provider} cannot be marked shipped`,
    );
  }

  const [stored] = await db
    .select()
    .from(channelConnectionTable)
    .where(
      and(
        eq(channelConnectionTable.organizationId, order.organizationId),
        eq(channelConnectionTable.provider, order.provider),
        eq(channelConnectionTable.status, "active"),
      ),
    );
  if (!stored) {
    throw new ShipOrderError(
      `The workspace has no active ${order.provider} connection`,
    );
  }

  const connection = await refreshConnection(db, provider, stored);
  await provider.markShipped(connection, order.externalId, shipment);

  const now = new Date().toISOString();
  await db
    .update(channelOrderTable)
    .set({
      status: "shipped",
      carrier: shipment.carrier,
      trackingNumber: shipment.trackingNumber,
      shippedAt: now,
      updatedAt: now,
    })
    .where(eq(channelOrderTable.id, order.id));
};
