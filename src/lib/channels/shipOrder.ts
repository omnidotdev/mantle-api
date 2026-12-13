import { and, eq } from "drizzle-orm";

import { getProvider } from "lib/channels";
import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { channelOrderTable } from "lib/db/schema/channelOrder.table";
import { ChannelRejectedError } from "./errors";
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

/** Longest channel error text passed on to the caller */
const MAX_REASON_LENGTH = 200;

/**
 * Whether marking the order shipped with `shipment` changes nothing (it is
 * already shipped with that tracking number); throws when it cannot be
 * shipped at all
 */
const isAlreadyShipped = (
  order: SelectChannelOrder,
  shipment: ChannelShipment,
): boolean => {
  if (
    order.status === "shipped" &&
    order.trackingNumber === shipment.trackingNumber
  ) {
    return true;
  }
  if (order.status === "cancelled") {
    throw new ShipOrderError("A cancelled order cannot be marked shipped");
  }
  return false;
};

/** A channel's refusal as an error the caller can act on */
const rejectionError = (err: ChannelRejectedError): ShipOrderError => {
  const reason = err.reason?.replace(/\s+/g, " ").trim();
  if (!reason) {
    return new ShipOrderError(
      `The ${err.provider} channel rejected the shipment; check the carrier and tracking number`,
    );
  }
  const shown =
    reason.length > MAX_REASON_LENGTH
      ? `${reason.slice(0, MAX_REASON_LENGTH)}...`
      : reason;
  return new ShipOrderError(
    `The ${err.provider} channel rejected the shipment: ${shown}`,
  );
};

/**
 * Record a shipment on the channel (which notifies the buyer), then mark the
 * order shipped with its carrier and tracking number. Marking it again with
 * the same tracking number is a no-op; a different one is sent to the channel
 * and replaces the stored tracking. The order is locked while the channel is
 * called, so concurrent or retried calls send each shipment once. A channel's
 * permanent refusal throws `ShipOrderError` with its reason. Authorization is
 * the caller's job
 */
export const shipOrder = async (
  db: ChannelDb,
  order: SelectChannelOrder,
  shipment: ChannelShipment,
): Promise<void> => {
  if (isAlreadyShipped(order, shipment)) return;

  const provider = getProvider(order.provider);
  if (!provider?.markShipped) {
    throw new ShipOrderError(
      `Orders from ${order.provider} cannot be marked shipped`,
    );
  }
  const markShipped = provider.markShipped.bind(provider);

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

  // Refreshed tokens are saved outside the transaction, so a failed shipment
  // never rolls back a refresh token the channel has already rotated
  const connection = await refreshConnection(db, provider, stored);

  await db.transaction(async (tx) => {
    // Re-read under a row lock: a concurrent call waits here, then sees the
    // shipment this one recorded
    const [locked] = await tx
      .select()
      .from(channelOrderTable)
      .where(eq(channelOrderTable.id, order.id))
      .for("update");
    if (!locked) throw new ShipOrderError("Order not found");
    if (isAlreadyShipped(locked, shipment)) return;

    try {
      await markShipped(connection, locked.externalId, shipment);
    } catch (err) {
      if (err instanceof ChannelRejectedError) {
        console.warn(
          `[orders] marking order ${locked.id} shipped was rejected: ${err.message}`,
        );
        throw rejectionError(err);
      }
      throw err;
    }

    const now = new Date().toISOString();
    await tx
      .update(channelOrderTable)
      .set({
        status: "shipped",
        carrier: shipment.carrier,
        trackingNumber: shipment.trackingNumber,
        shippedAt: now,
        updatedAt: now,
      })
      .where(eq(channelOrderTable.id, locked.id));
  });
};
