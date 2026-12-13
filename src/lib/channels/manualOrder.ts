import { randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { channelOrderTable } from "lib/db/schema/channelOrder.table";
import { channelOrderLineTable } from "lib/db/schema/channelOrderLine.table";
import { emitOrderCreated, resolveVariants } from "./orders";

import type { ChannelOrderShippingAddress } from "lib/db/schema/channelOrder.table";
import type { ChannelDb } from "./store";

/**
 * Provider of orders entered by hand (a direct sale, a gift, a replacement)
 * rather than pulled from a sales channel. Such an order has no connection,
 * and marking it shipped records the tracking without calling any channel
 */
export const MANUAL_PROVIDER = "manual";

type ManualOrderLineInput = {
  sku: string;
  quantity: number;
  /** Price the buyer paid per unit; 0 for a gift */
  unitPrice?: number | null;
};

export type ManualOrderInput = {
  lines: ManualOrderLineInput[];
  shippingAddress: {
    name: string;
    lines: string[];
    city: string;
    state?: string | null;
    zip: string;
    country: string;
    phone?: string | null;
  };
  /** Why the order exists, for the people fulfilling it */
  note?: string | null;
};

/** A manual order that cannot be created, with a message safe to show */
export class ManualOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManualOrderError";
  }
}

const MAX_LINES = 20;
const MAX_QUANTITY = 100;
const MAX_UNIT_PRICE = 100_000;
const MAX_FIELD_LENGTH = 200;
const MAX_NOTE_LENGTH = 1000;
const MAX_ADDRESS_LINES = 3;

/** Order id alphabet: no 0/O or 1/I, so ids read back unambiguously */
const ID_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/** A short id for the order, unique per provider (`M-7KQ2XW9D`) */
const generateExternalId = (): string =>
  `M-${[...randomBytes(8)].map((byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join("")}`;

/** `value` trimmed, or an error naming `field` when blank or too long */
const required = (value: string | null | undefined, field: string): string => {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) throw new ManualOrderError(`Give the ${field}`);
  if (trimmed.length > MAX_FIELD_LENGTH) {
    throw new ManualOrderError(
      `The ${field} is longer than ${MAX_FIELD_LENGTH} characters`,
    );
  }
  return trimmed;
};

/** `value` trimmed, or null when blank */
const optional = (
  value: string | null | undefined,
  field: string,
): string | null => (value?.trim() ? required(value, field) : null);

/** The address as stored, validated */
const toAddress = (
  address: ManualOrderInput["shippingAddress"],
): ChannelOrderShippingAddress => {
  const lines = address.lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw new ManualOrderError("Give the street address");
  if (lines.length > MAX_ADDRESS_LINES) {
    throw new ManualOrderError(
      `Give at most ${MAX_ADDRESS_LINES} street address lines`,
    );
  }
  for (const line of lines) required(line, "street address");

  const country = required(address.country, "country").toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) {
    throw new ManualOrderError(
      "Give the country as a two-letter code, like US",
    );
  }

  return {
    name: required(address.name, "recipient name"),
    lines,
    city: required(address.city, "city"),
    state: optional(address.state, "state"),
    zip: required(address.zip, "postal code"),
    country,
    phone: optional(address.phone, "phone number"),
  };
};

/** The lines as stored, validated, with same-SKU lines merged */
const toLines = (lines: ManualOrderLineInput[]) => {
  if (lines.length === 0) throw new ManualOrderError("Add at least one item");
  if (lines.length > MAX_LINES) {
    throw new ManualOrderError(`Add at most ${MAX_LINES} items`);
  }

  const bySku = new Map<string, { quantity: number; unitPrice: number }>();
  for (const line of lines) {
    const sku = required(line.sku, "SKU");
    if (
      !Number.isInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > MAX_QUANTITY
    ) {
      throw new ManualOrderError(
        `Give a quantity of 1 to ${MAX_QUANTITY} for ${sku}`,
      );
    }
    const unitPrice = line.unitPrice ?? 0;
    if (
      !Number.isFinite(unitPrice) ||
      unitPrice < 0 ||
      unitPrice > MAX_UNIT_PRICE
    ) {
      throw new ManualOrderError(`Give a valid unit price for ${sku}`);
    }

    const merged = bySku.get(sku);
    bySku.set(sku, {
      quantity: (merged?.quantity ?? 0) + line.quantity,
      unitPrice: merged ? Math.max(merged.unitPrice, unitPrice) : unitPrice,
    });
  }

  const merged = [...bySku].map(([sku, line]) => ({ sku, ...line }));
  for (const line of merged) {
    if (line.quantity > MAX_QUANTITY) {
      throw new ManualOrderError(
        `Give a quantity of 1 to ${MAX_QUANTITY} for ${line.sku}`,
      );
    }
  }
  return merged;
};

/** Attempts at drawing an unused order id */
const ID_ATTEMPTS = 3;

/**
 * Create a paid order entered by hand in the workspace, with its lines and
 * shipping address, and emit `mantle.order.created`, so fulfillment picks it
 * up like any channel order. Every SKU must belong to exactly one variant of
 * the workspace: an unknown or ambiguous SKU is an error, never a line with
 * nothing to fulfill. The address is never logged. Authorization is the
 * caller's job
 * @returns The new order's id
 */
export const createManualOrder = async (
  db: ChannelDb,
  organizationId: string,
  input: ManualOrderInput,
  { createdBy }: { createdBy?: string | null } = {},
): Promise<string> => {
  const lines = toLines(input.lines);
  const shippingAddress = toAddress(input.shippingAddress);
  const note = input.note?.trim() || null;
  if (note && note.length > MAX_NOTE_LENGTH) {
    throw new ManualOrderError(
      `The note is longer than ${MAX_NOTE_LENGTH} characters`,
    );
  }

  const variants = await resolveVariants(
    db,
    organizationId,
    lines.map((line) => line.sku),
  );
  const unknown = lines.filter((line) => !variants.has(line.sku));
  if (unknown.length > 0) {
    throw new ManualOrderError(
      `No single product variant has SKU ${unknown.map((line) => line.sku).join(", ")}`,
    );
  }

  const placedAt = new Date().toISOString();

  for (let attempt = 1; attempt <= ID_ATTEMPTS; attempt++) {
    const externalId = generateExternalId();
    const id = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(channelOrderTable)
        .values({
          organizationId,
          connectionId: null,
          provider: MANUAL_PROVIDER,
          externalId,
          status: "paid",
          shippingAddress,
          placedAt,
          metadata: { note, createdBy: createdBy ?? null },
        })
        .onConflictDoNothing({
          target: [channelOrderTable.provider, channelOrderTable.externalId],
        })
        .returning({ id: channelOrderTable.id });
      if (!created) return null;

      await tx.insert(channelOrderLineTable).values(
        lines.map((line, index) => ({
          channelOrderId: created.id,
          externalId: `${externalId}-${index + 1}`,
          sku: line.sku,
          productVariantId: variants.get(line.sku) ?? null,
          quantity: line.quantity,
          unitPrice: line.unitPrice.toFixed(2),
          title: null,
        })),
      );
      return created.id;
    });

    if (id) {
      emitOrderCreated({
        id,
        organizationId,
        connectionId: null,
        provider: MANUAL_PROVIDER,
        externalId,
        placedAt,
      });
      return id;
    }
  }

  throw new Error("Could not draw an unused manual order id");
};

/**
 * Cancel a hand-entered order that has not shipped. Cancelling it again
 * changes nothing; an order from a sales channel, or one already shipped, is
 * an error. Authorization is the caller's job
 */
export const cancelManualOrder = async (
  db: ChannelDb,
  channelOrderId: string,
): Promise<void> => {
  const [order] = await db
    .select({
      provider: channelOrderTable.provider,
      status: channelOrderTable.status,
    })
    .from(channelOrderTable)
    .where(eq(channelOrderTable.id, channelOrderId));
  if (!order) throw new ManualOrderError("Order not found");
  if (order.provider !== MANUAL_PROVIDER) {
    throw new ManualOrderError(
      `Cancel ${order.provider} orders on ${order.provider}`,
    );
  }

  const [cancelled] = await db
    .update(channelOrderTable)
    .set({ status: "cancelled", updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(channelOrderTable.id, channelOrderId),
        eq(channelOrderTable.status, "paid"),
      ),
    )
    .returning({ id: channelOrderTable.id });
  if (cancelled) return;

  const [current] = await db
    .select({ status: channelOrderTable.status })
    .from(channelOrderTable)
    .where(eq(channelOrderTable.id, channelOrderId));
  if (current?.status !== "cancelled") {
    throw new ManualOrderError("A shipped order cannot be cancelled");
  }
};
