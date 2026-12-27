import { Elysia, t } from "elysia";

import { HALO_PARTNERS_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import {
  eventTime,
  occurredTime,
  readVortexEvent,
} from "lib/vortex/signedEvent";
import { recordChannelDispute } from "./disputes";
import {
  findHaloProgram,
  findHaloSaleWorkspace,
  recordHaloOrder,
  recordHaloOrderCancelled,
  recordHaloRefund,
} from "./haloOrders";
import { emitCommissionEvents } from "./ledger";

import type { HaloOrderLine } from "./haloOrders";

/** Longest id kept from an event */
const MAX_ID = 128;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY = /^[A-Za-z]{3}$/;
/** A dispute status as the processor names it, e.g. needs_response */
const DISPUTE_STATUS = /^[a-z_]{1,40}$/;
/** Longest code kept; partner codes are at most 20 */
const MAX_CODE = 64;

const id = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() && value.length <= MAX_ID
    ? value.trim()
    : undefined;

const uuid = (value: unknown): string | undefined =>
  typeof value === "string" && UUID.test(value)
    ? value.toLowerCase()
    : undefined;

/** A whole, non-negative amount in minor units */
const minorAmount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

/** An optional amount: absent or null reads as zero */
const optionalMinor = (value: unknown): number | undefined =>
  value === undefined || value === null ? 0 : minorAmount(value);

const currencyOf = (value: unknown): string | undefined =>
  typeof value === "string" && CURRENCY.test(value)
    ? value.toUpperCase()
    : undefined;

const codeOf = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() && value.length <= MAX_CODE
    ? value.trim()
    : undefined;

/** Most lines read from one order */
const MAX_LINES = 500;

/**
 * The order's lines with the code's coverage, or null when the order does not
 * say which lines the code covers: no lines, an older payload without
 * coverage, a line Halo recorded none for (such as a sales channel's order),
 * or one that does not add up. The order then waits for review on its whole
 * item subtotal after the discount, since a code may leave items out
 */
const coveredLinesOf = (value: unknown): HaloOrderLine[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LINES)
    return null;

  const lines: HaloOrderLine[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") return null;
    const line = raw as Record<string, unknown>;
    const total = minorAmount(line.total);
    const discountAmount = minorAmount(line.discountAmount);
    if (
      typeof line.discountApplied !== "boolean" ||
      total === undefined ||
      discountAmount === undefined ||
      discountAmount > total
    )
      return null;
    lines.push({
      discountApplied: line.discountApplied,
      total,
      discountAmount,
    });
  }

  return lines;
};

interface HaloPartnersWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs these events with, defaults to
   * HALO_PARTNERS_WEBHOOK_SECRET. When unset every request is refused (fail
   * closed)
   */
  webhookSecret?: string;
}

/**
 * `POST /webhooks/halo-partners`: Halo store orders for partner programs
 * that sell on Halo, delivered by Vortex as HMAC-signed CloudEvents
 * (envelope mode, `x-vortex-signature`, hex HMAC-SHA256 of the raw body).
 * Each event lands in the program naming its Halo store in the store's own
 * workspace (lib/partners/haloOrders); an event for a store no program names
 * is acked without effect.
 *
 * `halo.order.confirmed` credits an order that used a partner's code, on
 * the items the code covers (its lines' `discountApplied` and
 * `discountAmount`), on the day it was confirmed (`confirmedAt`, falling
 * back to the event's `time` for an event without it, since Halo may deliver
 * it hours late); one that does not say which waits for review,
 * `halo.order.cancelled` and a full `halo.payment.refunded` undo it, and a
 * partial refund leaves it earning on what is left when the order paid for
 * nothing but the covered items, and holds it for review otherwise (shipping,
 * tax or other items may be what was refunded). A refund Halo sends
 * without its store (it could not read the order's store) is applied to the
 * sale with its order id, in the workspace it names or, naming none, the one
 * that recorded the sale. Every other event, and one missing what it needs,
 * is acked without effect.
 *
 * `halo.payment.disputed` holds a disputed order's credit while the
 * chargeback is open, undoes it when lost and restores it when won
 * (lib/partners/disputes).
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body a
 * 400, and a failed write a 500 so Vortex retries it (every write is
 * idempotent). Never logs buyer details
 */
export const createHaloPartnersWebhook = ({
  db = dbPool,
  webhookSecret = HALO_PARTNERS_WEBHOOK_SECRET,
}: HaloPartnersWebhookDeps = {}) => {
  /** Apply a `halo.payment.refunded` event to the sale in `organizationId` */
  const refund = async (
    organizationId: string,
    orderId: string,
    data: Record<string, unknown>,
  ) => {
    const refundedAmount = minorAmount(data.refundedAmount);
    const currency = currencyOf(data.currency);
    if (
      refundedAmount === undefined ||
      !currency ||
      typeof data.full !== "boolean"
    )
      return { received: true };

    const { outcome, events } = await recordHaloRefund(db, organizationId, {
      orderId,
      refundedAmount,
      currency,
      full: data.full,
    });
    emitCommissionEvents(events);
    // biome-ignore lint/suspicious/noConsole: webhook observability
    console.log(`[Halo partners] order ${orderId} refunded: ${outcome}`);

    return { received: true };
  };

  return new Elysia({ name: "halo-partners-webhook" }).post(
    "/webhooks/halo-partners",
    async ({ request, headers, set }) => {
      const read = readVortexEvent(
        await request.text(),
        headers["x-vortex-signature"],
        webhookSecret,
        "HALO_PARTNERS_WEBHOOK_SECRET",
      );
      if (!read.ok) {
        set.status = read.status;
        return { error: read.error };
      }

      const { event } = read;
      const data = event.data ?? {};
      const type = String(event.type);
      if (
        type !== "halo.order.confirmed" &&
        type !== "halo.order.cancelled" &&
        type !== "halo.payment.refunded" &&
        type !== "halo.payment.disputed"
      )
        return { received: true };

      const orderId = uuid(data.orderId);
      const storeId = uuid(data.storeId);
      if (!orderId) return { received: true };

      try {
        // Halo sends a refund without its store, and so without its
        // workspace, when it could not read the order's store: the sale is
        // then found by its order id alone
        if (type === "halo.payment.refunded" && data.storeId === null) {
          const organizationId =
            id(data.organizationId) ??
            (await findHaloSaleWorkspace(db, orderId));
          if (!organizationId) {
            // biome-ignore lint/suspicious/noConsole: webhook observability
            console.log(
              `[Halo partners] order ${orderId} refunded: not_credited`,
            );
            return { received: true };
          }

          return await refund(organizationId, orderId, data);
        }

        const organizationId = id(data.organizationId);
        if (!storeId || !organizationId) return { received: true };

        const program = await findHaloProgram(db, organizationId, storeId);
        if (!program) return { received: true };

        if (type === "halo.order.confirmed") {
          const code = codeOf(data.discountCode);
          const currency = currencyOf(data.currency);
          const subtotal = minorAmount(data.subtotal);
          const total = minorAmount(data.total);
          const discountTotal = optionalMinor(data.discountTotal);
          const shippingTotal = optionalMinor(data.shippingTotal);
          const taxTotal = optionalMinor(data.taxTotal);
          if (
            !code ||
            !currency ||
            subtotal === undefined ||
            total === undefined ||
            discountTotal === undefined ||
            shippingTotal === undefined ||
            taxTotal === undefined
          )
            return { received: true };

          const { outcome, events } = await recordHaloOrder(
            db,
            organizationId,
            program.id,
            {
              orderId,
              code,
              currency,
              subtotal,
              discountTotal,
              shippingTotal,
              taxTotal,
              total,
              lines: coveredLinesOf(data.lines),
              confirmedAt: occurredTime(data.confirmedAt, event.time),
            },
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(`[Halo partners] order ${orderId} confirmed: ${outcome}`);
        } else if (type === "halo.order.cancelled") {
          const { outcome, events } = await recordHaloOrderCancelled(
            db,
            organizationId,
            orderId,
            occurredTime(data.cancelledAt, event.time),
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(`[Halo partners] order ${orderId} cancelled: ${outcome}`);
        } else if (type === "halo.payment.disputed") {
          const disputeId = id(data.disputeId);
          const amountDisputed = minorAmount(data.amountDisputed);
          const currency = currencyOf(data.currency);
          const status =
            typeof data.status === "string" && DISPUTE_STATUS.test(data.status)
              ? data.status
              : undefined;
          if (
            !disputeId ||
            !status ||
            amountDisputed === undefined ||
            !currency
          )
            return { received: true };

          const { outcome, events } = await recordChannelDispute(
            db,
            organizationId,
            {
              channel: "halo",
              externalOrderId: orderId,
              programId: program.id,
              disputeId,
              status,
              amountDisputed,
              currency,
              reportedAt: eventTime(event.time),
            },
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Halo partners] order ${orderId} disputed (${status}): ${outcome}`,
          );
        } else {
          return await refund(organizationId, orderId, data);
        }
      } catch (err) {
        console.error(
          `[Halo partners] failed to record ${type}:`,
          describeError(err),
        );
        set.status = 500;
        return { error: "Internal Server Error" };
      }

      return { received: true };
    },
    {
      headers: t.Object({
        "x-vortex-signature": t.Optional(t.String()),
      }),
    },
  );
};

const haloPartnersWebhook = createHaloPartnersWebhook();

export default haloPartnersWebhook;
