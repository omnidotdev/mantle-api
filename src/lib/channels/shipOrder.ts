import { and, eq, sql } from "drizzle-orm";

import { getProvider } from "lib/channels";
import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { channelOrderTable } from "lib/db/schema/channelOrder.table";
import describeError from "lib/logging/describeError";
import { ChannelRejectedError } from "./errors";
import { MANUAL_PROVIDER } from "./manualOrder";
import { refreshConnection } from "./store";

import type { SelectChannelOrder } from "lib/db/schema/channelOrder.table";
import type { ChannelDb } from "./store";
import type { ChannelShipment } from "./types";

/**
 * Why an order could not be marked shipped, for callers that retry:
 * `SHIP_REJECTED` will not succeed on retry (cancelled order, channel refusal),
 * `SHIP_IN_PROGRESS` and `CHANNEL_UNAVAILABLE` may
 */
export type ShipOrderErrorCode =
  | "SHIP_REJECTED"
  | "SHIP_IN_PROGRESS"
  | "CHANNEL_UNAVAILABLE";

/** An order that cannot be marked shipped, with a message safe to show */
export class ShipOrderError extends Error {
  readonly code: ShipOrderErrorCode;

  constructor(message: string, code: ShipOrderErrorCode = "SHIP_REJECTED") {
    super(message);
    this.name = "ShipOrderError";
    this.code = code;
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
 * How long a claim on an order holds off other calls. Well over the channel
 * deadline, so a claim never lapses while its call can still reach the channel
 */
export const SHIP_CLAIM_TTL_MS = 2 * 60 * 1000;

/**
 * Longest the channel call may take, rate-limit retries included. No
 * transaction is open meanwhile, so the database's timeouts do not apply
 */
const CHANNEL_DEADLINE_MS = 30 * 1000;

/** Whether `trackingNumber` was already sent to the channel for the order */
const wasSent = (order: SelectChannelOrder, trackingNumber: string): boolean =>
  order.trackingNumber === trackingNumber ||
  order.shippedTrackingNumbers.includes(trackingNumber);

/**
 * Whether marking the order shipped with `shipment` changes nothing (its
 * tracking number was already sent); throws when it cannot be shipped at all
 */
const isAlreadyShipped = (
  order: SelectChannelOrder,
  shipment: ChannelShipment,
): boolean => {
  if (wasSent(order, shipment.trackingNumber)) return true;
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

/** Attempts at recording a shipment the channel accepted */
const RECORD_ATTEMPTS = 3;

/** Pause before re-attempting the record write, multiplied by the attempt */
const RECORD_RETRY_DELAY_MS = 250;

/**
 * Whether two tracking numbers are the same, ignoring case and whitespace
 * (the channel may normalize what it was sent)
 */
const isSameTracking = (a: string, b: string): boolean => {
  const normalize = (value: string) => value.replace(/\s+/g, "").toUpperCase();
  return normalize(a) === normalize(b);
};

/**
 * Mark the order shipped with `shipment` as its latest tracking, add the
 * number to the ones sent and release the claim, in one statement. Retried,
 * as the channel already has the shipment
 */
const recordShipment = async (
  db: ChannelDb,
  orderId: string,
  shipment: ChannelShipment,
): Promise<void> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const now = new Date().toISOString();
      await db
        .update(channelOrderTable)
        .set({
          // An order the sync cancelled meanwhile stays cancelled; the number
          // is still recorded, as the channel has the shipment
          status: sql`case when ${channelOrderTable.status} = 'cancelled' then ${channelOrderTable.status} else 'shipped' end`,
          carrier: shipment.carrier,
          trackingNumber: shipment.trackingNumber,
          shippedTrackingNumbers: sql`array_append(array_remove(${channelOrderTable.shippedTrackingNumbers}, ${shipment.trackingNumber}::text), ${shipment.trackingNumber}::text)`,
          shippedAt: now,
          shipClaimedAt: null,
          updatedAt: now,
        })
        .where(eq(channelOrderTable.id, orderId));
      return;
    } catch (err) {
      console.warn(
        `[orders] recording the shipment of order ${orderId} failed (attempt ${attempt} of ${RECORD_ATTEMPTS}): ${describeError(err)}`,
      );
      if (attempt >= RECORD_ATTEMPTS) throw err;
      await new Promise((resolve) =>
        setTimeout(resolve, RECORD_RETRY_DELAY_MS * attempt),
      );
    }
  }
};

/**
 * Claim the order for one shipment, returning the claim's timestamp, or null
 * when there is nothing to send. Locks the row only for this short
 * transaction; a fresh claim held by another call fails retryably
 */
const claimOrder = (
  db: ChannelDb,
  orderId: string,
  shipment: ChannelShipment,
): Promise<string | null> =>
  db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(channelOrderTable)
      .where(eq(channelOrderTable.id, orderId))
      .for("update");
    if (!locked) throw new ShipOrderError("Order not found");
    if (isAlreadyShipped(locked, shipment)) return null;

    if (
      locked.shipClaimedAt &&
      Date.now() - Date.parse(locked.shipClaimedAt) < SHIP_CLAIM_TTL_MS
    ) {
      throw new ShipOrderError(
        "This order is already being marked shipped; try again in a few minutes",
        "SHIP_IN_PROGRESS",
      );
    }

    const claimedAt = new Date().toISOString();
    await tx
      .update(channelOrderTable)
      .set({ shipClaimedAt: claimedAt })
      .where(eq(channelOrderTable.id, orderId));
    return claimedAt;
  });

/** Drop the claim taken at `claimedAt`, if still held; never throws */
const releaseClaim = async (
  db: ChannelDb,
  orderId: string,
  claimedAt: string,
): Promise<void> => {
  try {
    await db
      .update(channelOrderTable)
      .set({ shipClaimedAt: null })
      .where(
        and(
          eq(channelOrderTable.id, orderId),
          eq(channelOrderTable.shipClaimedAt, claimedAt),
        ),
      );
  } catch (err) {
    console.warn(
      `[orders] releasing the shipping claim on order ${orderId} failed: ${describeError(err)}`,
    );
  }
};

/**
 * Record a shipment on the channel (which notifies the buyer), then mark the
 * order shipped with its carrier and tracking number. A tracking number
 * already sent for the order is a no-op, so a retry (even of an earlier
 * number of a split shipment) never notifies the buyer twice; a new one is
 * sent to the channel and becomes the order's latest tracking.
 *
 * The order is claimed in a short transaction before the channel is called,
 * and no transaction is held across the call: a concurrent call fails
 * retryably until the claim is released or goes stale (`SHIP_CLAIM_TTL_MS`).
 * Under the claim the channel's order is read first, and a number already on
 * it is recorded without being sent again, so a retry after a call that
 * failed late (or after a failed record write) never ships twice.
 * A channel's permanent refusal throws `ShipOrderError` with its reason.
 * Authorization is the caller's job
 */
export const shipOrder = async (
  db: ChannelDb,
  order: SelectChannelOrder,
  shipment: ChannelShipment,
): Promise<void> => {
  if (isAlreadyShipped(order, shipment)) return;

  // A hand-entered order has no channel to tell: record the tracking only.
  // The write is idempotent, so no claim is needed
  if (order.provider === MANUAL_PROVIDER) {
    await recordShipment(db, order.id, shipment);
    return;
  }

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
      "CHANNEL_UNAVAILABLE",
    );
  }

  const claimedAt = await claimOrder(db, order.id, shipment);
  if (!claimedAt) return;

  try {
    const signal = AbortSignal.timeout(CHANNEL_DEADLINE_MS);
    const connection = await refreshConnection(db, provider, stored);
    // A shipment an earlier call sent may have been applied though that call
    // failed (a timeout or 5xx after the fact): adopt it instead of sending it
    // again, which would notify the buyer twice
    const onChannel =
      (await provider.shipmentTrackingNumbers?.(connection, order.externalId, {
        signal,
      })) ?? [];
    if (
      !onChannel.some((sent) => isSameTracking(sent, shipment.trackingNumber))
    ) {
      await markShipped(connection, order.externalId, shipment, { signal });
    }
  } catch (err) {
    await releaseClaim(db, order.id, claimedAt);
    if (err instanceof ChannelRejectedError) {
      console.warn(
        `[orders] marking order ${order.id} shipped was rejected: ${describeError(err)}`,
      );
      throw rejectionError(err);
    }
    throw err;
  }

  try {
    await recordShipment(db, order.id, shipment);
  } catch (err) {
    // The channel has the shipment; a retry finds it there and only records it
    await releaseClaim(db, order.id, claimedAt);
    throw err;
  }
};
