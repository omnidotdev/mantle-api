import {
  index,
  integer,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { channelOrderTable } from "./channelOrder.table";
import { productVariantTable } from "./productVariant.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * One line of a channel order (an Etsy transaction). `product_variant_id` is
 * resolved by exact SKU within the order's workspace when the order is pulled,
 * and stays null when no single variant holds the SKU
 */
export const channelOrderLineTable = pgTable(
  "channel_order_line",
  {
    id: generateDefaultId(),
    channelOrderId: uuid("channel_order_id")
      .notNull()
      .references(() => channelOrderTable.id, { onDelete: "cascade" }),
    /** The channel's line id (Etsy `transaction_id`) */
    externalId: text("external_id").notNull(),
    sku: text(),
    productVariantId: uuid("product_variant_id").references(
      () => productVariantTable.id,
      { onDelete: "set null" },
    ),
    quantity: integer().notNull(),
    /** Price of one unit, in the order's currency */
    unitPrice: numeric("unit_price", { precision: 12, scale: 2 }).notNull(),
    title: text(),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("channel_order_line_channel_order_id_external_id_idx").on(
      table.channelOrderId,
      table.externalId,
    ),
    index("channel_order_line_channel_order_id_idx").on(table.channelOrderId),
    index("channel_order_line_product_variant_id_idx").on(
      table.productVariantId,
    ),
  ],
);

export type InsertChannelOrderLine = InferInsertModel<
  typeof channelOrderLineTable
>;
export type SelectChannelOrderLine = InferSelectModel<
  typeof channelOrderLineTable
>;
