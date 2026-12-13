import { ChannelRejectedError, ChannelScopeError } from "../errors";
import { EtsyApiError, etsyRequest, shopIdOf } from "./api";

import type { ChannelOrderShippingAddress } from "lib/db/schema/channelOrder.table";
import type {
  ChannelAuth,
  ChannelOrder,
  ChannelOrderLine,
  ChannelShipment,
} from "../types";
import type {
  EtsyReceipt,
  EtsyReceiptShipment,
  EtsyTransaction,
} from "./types";

/** Most receipts Etsy returns per page */
const PAGE_LIMIT = 100;

/** Receipt statuses that mean the order will not be fulfilled */
const CANCELLED_STATUSES: ReadonlySet<string> = new Set([
  "canceled",
  "cancelled",
  "fully refunded",
]);

/**
 * Whether Etsy refused a call for good: a 4xx other than an expired token
 * (401), a missing scope (403) or the rate limit (429)
 */
const isRejection = (status: number): boolean =>
  status >= 400 &&
  status < 500 &&
  status !== 401 &&
  status !== 403 &&
  status !== 429;

const fromEpochSeconds = (seconds: number): Date => new Date(seconds * 1000);

/** Rethrow a scope refusal (403) as a typed error naming the scope */
const rethrowScope = (err: unknown, scope: string): never => {
  if (err instanceof EtsyApiError && err.status === 403) {
    throw new ChannelScopeError("etsy", scope);
  }
  throw err;
};

const toLine = (transaction: EtsyTransaction): ChannelOrderLine => ({
  externalId: String(transaction.transaction_id),
  sku: transaction.sku?.trim() || null,
  quantity: transaction.quantity,
  unitPrice: transaction.price.amount / transaction.price.divisor,
  title: transaction.title ?? null,
});

const toShippingAddress = (
  receipt: EtsyReceipt,
): ChannelOrderShippingAddress => ({
  name: receipt.name ?? null,
  lines: [receipt.first_line, receipt.second_line].filter(
    (line): line is string => !!line?.trim(),
  ),
  city: receipt.city ?? null,
  state: receipt.state ?? null,
  zip: receipt.zip ?? null,
  country: receipt.country_iso ?? null,
  // Etsy receipts carry no phone number
  phone: null,
});

/** The receipt's latest shipment with a tracking code, if any */
const latestShipment = (
  shipments: EtsyReceiptShipment[] | null | undefined,
): EtsyReceiptShipment | null =>
  (shipments ?? [])
    .filter((shipment) => !!shipment.tracking_code)
    .sort(
      (a, b) =>
        (b.shipment_notification_timestamp ?? 0) -
        (a.shipment_notification_timestamp ?? 0),
    )[0] ?? null;

/**
 * Map a receipt to a channel order. Null for an unpaid receipt, which is not
 * an order to fulfill yet. A canceled or fully refunded receipt maps to
 * `cancelled`, else a shipped one to `shipped`, else `paid`
 */
export const toChannelOrder = (receipt: EtsyReceipt): ChannelOrder | null => {
  if (!receipt.is_paid) return null;

  const isCancelled = CANCELLED_STATUSES.has(receipt.status.toLowerCase());
  const shipment = latestShipment(receipt.shipments);

  return {
    externalId: String(receipt.receipt_id),
    status: isCancelled ? "cancelled" : receipt.is_shipped ? "shipped" : "paid",
    placedAt: fromEpochSeconds(receipt.created_timestamp),
    shippingAddress: toShippingAddress(receipt),
    shippedAt: shipment?.shipment_notification_timestamp
      ? fromEpochSeconds(shipment.shipment_notification_timestamp)
      : null,
    carrier: shipment?.carrier_name ?? null,
    trackingNumber: shipment?.tracking_code ?? null,
    lines: receipt.transactions.map(toLine),
    metadata: {
      ...(receipt.grandtotal
        ? { currency: receipt.grandtotal.currency_code }
        : {}),
      etsyStatus: receipt.status,
    },
  };
};

/**
 * Paid receipts changed since `since` (new ones, and older ones that were
 * since shipped, cancelled or refunded), every page. Needs the
 * `transactions_r` scope
 */
export const listOrders = async (
  auth: ChannelAuth,
  since: Date,
): Promise<ChannelOrder[]> => {
  const shopId = shopIdOf(auth);
  const minModified = Math.floor(since.getTime() / 1000);

  const receipts: EtsyReceipt[] = [];
  try {
    for (let offset = 0; ; offset += PAGE_LIMIT) {
      const page = await etsyRequest<{ count: number; results: EtsyReceipt[] }>(
        auth,
        "getShopReceipts",
        `/shops/${shopId}/receipts?was_paid=true&min_last_modified=${minModified}&limit=${PAGE_LIMIT}&offset=${offset}`,
      );
      receipts.push(...page.results);
      if (page.results.length === 0 || receipts.length >= page.count) break;
    }
  } catch (err) {
    rethrowScope(err, "transactions_r");
  }

  return receipts.flatMap((receipt) => toChannelOrder(receipt) ?? []);
};

/**
 * Add tracking to a receipt, which marks it shipped and notifies the buyer.
 * Needs the `transactions_w` scope. The carrier is passed through lowercased
 * (Etsy takes `other` for a carrier it does not list). A permanent refusal
 * (an unknown carrier or receipt) throws `ChannelRejectedError` with Etsy's
 * reason
 */
export const markShipped = async (
  auth: ChannelAuth,
  externalId: string,
  { carrier, trackingNumber }: ChannelShipment,
  { signal }: { signal?: AbortSignal } = {},
): Promise<void> => {
  try {
    await etsyRequest(
      auth,
      "createReceiptShipment",
      `/shops/${shopIdOf(auth)}/receipts/${externalId}/tracking`,
      {
        method: "POST",
        // Etsy documents this call as form-encoded; a JSON body can mark the
        // receipt shipped yet drop the tracking code and carrier
        urlencoded: {
          tracking_code: trackingNumber,
          carrier_name: carrier.toLowerCase(),
        },
        signal,
      },
    );
  } catch (err) {
    if (err instanceof EtsyApiError && isRejection(err.status)) {
      throw new ChannelRejectedError("etsy", err.status, err.detail);
    }
    rethrowScope(err, "transactions_w");
  }
};
