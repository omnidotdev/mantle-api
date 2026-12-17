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

/**
 * Rethrow a failed shipping call: a permanent refusal (an unknown carrier or
 * receipt) as `ChannelRejectedError` with Etsy's reason, a missing scope as
 * `ChannelScopeError`, anything else as is (retryable)
 */
const rethrowShippingError = (err: unknown, scope: string): never => {
  if (err instanceof EtsyApiError && isRejection(err.status)) {
    throw new ChannelRejectedError("etsy", err.status, err.detail);
  }
  return rethrowScope(err, scope);
};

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

/** The receipt's shipments with a tracking code, oldest first */
const trackedShipments = (
  shipments: EtsyReceiptShipment[] | null | undefined,
): Array<EtsyReceiptShipment & { tracking_code: string }> =>
  (shipments ?? [])
    .filter(
      (shipment): shipment is EtsyReceiptShipment & { tracking_code: string } =>
        !!shipment.tracking_code,
    )
    .sort(
      (a, b) =>
        (a.shipment_notification_timestamp ?? 0) -
        (b.shipment_notification_timestamp ?? 0),
    );

/** Tracking numbers of the receipt's shipments, oldest first, each once */
const trackingNumbersOf = (
  shipments: EtsyReceiptShipment[] | null | undefined,
): string[] => [
  ...new Set(
    trackedShipments(shipments).map((shipment) => shipment.tracking_code),
  ),
];

/**
 * Map a receipt to a channel order. Null for an unpaid receipt, which is not
 * an order to fulfill yet. A canceled or fully refunded receipt maps to
 * `cancelled`, else a shipped one to `shipped`, else `paid`
 */
export const toChannelOrder = (receipt: EtsyReceipt): ChannelOrder | null => {
  if (!receipt.is_paid) return null;

  const isCancelled = CANCELLED_STATUSES.has(receipt.status.toLowerCase());
  const shipment = trackedShipments(receipt.shipments).at(-1);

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
    trackingNumbers: trackingNumbersOf(receipt.shipments),
    lines: receipt.transactions.map(toLine),
    metadata: {
      ...(receipt.grandtotal
        ? { currency: receipt.grandtotal.currency_code }
        : {}),
      // A coupon's amount, so partner coupon orders not imported yet can be counted
      ...(receipt.discount_amt
        ? {
            discount:
              receipt.discount_amt.amount / receipt.discount_amt.divisor,
          }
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
    rethrowShippingError(err, "transactions_w");
  }
};

/**
 * Tracking numbers of the shipments already on a receipt (getShopReceipt).
 * Needs the `transactions_r` scope
 */
export const shipmentTrackingNumbers = async (
  auth: ChannelAuth,
  externalId: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<string[]> => {
  try {
    const receipt = await etsyRequest<EtsyReceipt>(
      auth,
      "getShopReceipt",
      `/shops/${shopIdOf(auth)}/receipts/${externalId}`,
      { signal },
    );
    return trackingNumbersOf(receipt.shipments);
  } catch (err) {
    return rethrowShippingError(err, "transactions_r");
  }
};

/** What Etsy says now about a receipt, for a partner commission's approval */
export type EtsyReceiptState =
  | "ok"
  | "cancelled"
  | "refunded"
  | "partially_refunded";

/**
 * A receipt's current state from Etsy (getShopReceipt), or null when Etsy
 * has no such receipt in the shop (404). Anything else that fails (network,
 * expired token, rate limit) throws, so the caller can try again later.
 * Needs the `transactions_r` scope
 */
export const receiptState = async (
  auth: ChannelAuth,
  externalId: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<EtsyReceiptState | null> => {
  try {
    const receipt = await etsyRequest<EtsyReceipt>(
      auth,
      "getShopReceipt",
      `/shops/${shopIdOf(auth)}/receipts/${externalId}`,
      { signal },
    );
    const status = receipt.status.toLowerCase();

    if (status === "fully refunded") return "refunded";
    if (status === "partially refunded") return "partially_refunded";
    if (CANCELLED_STATUSES.has(status)) return "cancelled";
    return "ok";
  } catch (err) {
    if (err instanceof EtsyApiError && err.status === 404) return null;
    return rethrowScope(err, "transactions_r");
  }
};
