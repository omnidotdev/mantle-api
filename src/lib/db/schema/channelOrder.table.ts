import { sql } from "drizzle-orm";
import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { channelConnectionTable } from "./channelConnection.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Where a channel order ships. Personal data: never logged, and over GraphQL
 * served only to trusted services and workspace owners and admins
 */
export type ChannelOrderShippingAddress = {
  name: string | null;
  /** Street lines, in order */
  lines: string[];
  city: string | null;
  state: string | null;
  zip: string | null;
  /** ISO 3166-1 alpha-2 country code */
  country: string | null;
  phone: string | null;
};

/** Order lifecycle: `paid` (to fulfill), `shipped` or `cancelled` */
export const CHANNEL_ORDER_STATUSES = ["paid", "shipped", "cancelled"] as const;

export type ChannelOrderStatus = (typeof CHANNEL_ORDER_STATUSES)[number];

/**
 * An order placed on a sales channel (an Etsy receipt), pulled by the order
 * sync (lib/channels/orders), or entered by hand (provider `manual`, no
 * connection; lib/channels/manualOrder). Written only by the sync,
 * `markOrderShipped` and the manual order mutations: read-only over the
 * generated CRUD. `status` is validated in the app
 * (CHANNEL_ORDER_STATUSES). `updated_at` is set by every write, so consumers
 * can poll for changes since their last read
 */
export const channelOrderTable = pgTable(
  "channel_order",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    /** The connection the order was pulled through; kept when it is removed */
    connectionId: uuid("connection_id").references(
      () => channelConnectionTable.id,
      { onDelete: "set null" },
    ),
    provider: text().notNull(),
    /** The channel's order id (Etsy `receipt_id`) */
    externalId: text("external_id").notNull(),
    status: text().$type<ChannelOrderStatus>().notNull(),
    shippingAddress:
      jsonb("shipping_address").$type<ChannelOrderShippingAddress>(),
    placedAt: timestamp("placed_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
    shippedAt: timestamp("shipped_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    carrier: text(),
    /** The latest tracking number recorded for the order */
    trackingNumber: text("tracking_number"),
    /**
     * Every tracking number already sent to the channel, so sending one again
     * (a retried earlier number of a split shipment) changes nothing
     */
    shippedTrackingNumbers: text("shipped_tracking_numbers")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * When a `markOrderShipped` call claimed the order to send a shipment to
     * the channel; null when none is in flight. A claim older than the claim
     * TTL (lib/channels/shipOrder) is stale and may be taken over
     */
    shipClaimedAt: timestamp("ship_claimed_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /** Channel-specific order facts (e.g. currency), never personal data */
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("channel_order_provider_external_id_idx").on(
      table.provider,
      table.externalId,
    ),
    index("channel_order_organization_id_idx").on(table.organizationId),
    index("channel_order_status_idx").on(table.status),
    index("channel_order_updated_at_idx").on(table.updatedAt),
    index("channel_order_placed_at_idx").on(table.placedAt),
    index("channel_order_connection_id_idx").on(table.connectionId),
  ],
);

export type InsertChannelOrder = InferInsertModel<typeof channelOrderTable>;
export type SelectChannelOrder = InferSelectModel<typeof channelOrderTable>;
