import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { listingTemplateTable } from "./listingTemplate.table";
import { supplierTable } from "./supplier.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const productTable = pgTable(
  "product",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    name: text().notNull(),
    description: text(),
    sku: text(),
    unitPrice: numeric("unit_price", { precision: 12, scale: 2 }),
    currentQuantity: integer("current_quantity").default(0),
    lowStockThreshold: integer("low_stock_threshold"),
    supplierId: uuid("supplier_id").references(() => supplierTable.id, {
      onDelete: "set null",
    }),
    /**
     * How the product reaches a buyer: `stocked` (shipped from stock on hand),
     * `dropship` (shipped by the supplier) or `made_to_order` (produced after
     * the order, so its channel quantity is a capacity figure, not stock)
     */
    fulfillmentType: text("fulfillment_type").default("stocked"),
    supplierSku: text("supplier_sku"),
    upc: text(),
    costPrice: numeric("cost_price", { precision: 12, scale: 2 }),
    retailPrice: numeric("retail_price", { precision: 12, scale: 2 }),
    weight: numeric({ precision: 8, scale: 2 }),
    category1: text(),
    category2: text(),
    imageUrl: text("image_url"),
    imageUrl2: text("image_url_2"),
    imageUrl3: text("image_url_3"),
    isRestricted: boolean("is_restricted").default(false),
    isActive: boolean("is_active").default(true),
    channels: text().array().default([]),
    /**
     * The workspace's listing template whose copy the product's channel
     * listings use. With one, `description` is the product's own intro (the
     * template's `{{description}}`) rather than the full listing copy
     */
    listingTemplateId: uuid("listing_template_id").references(
      () => listingTemplateTable.id,
      { onDelete: "set null" },
    ),
    /** Values for the listing template's own placeholders, by key */
    templateFields: jsonb("template_fields")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    /** The product's own channel-agnostic keywords, ahead of a template's */
    tags: jsonb().$type<string[]>().notNull().default([]),
    /**
     * The workspace's own groupings of the product (e.g. Zodiac), to pick
     * products by: a partner's featured products, a site's product sections.
     * Never sent to a sales channel, unlike `tags` (which become listing
     * keywords), so a collection changes no live listing
     */
    collections: text().array().notNull().default(sql`'{}'::text[]`),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("product_organization_id_idx").on(table.organizationId),
    uniqueIndex("product_organization_id_sku_idx").on(
      table.organizationId,
      table.sku,
    ),
    index("product_listing_template_id_idx").on(table.listingTemplateId),
    check(
      "product_template_fields_check",
      sql`jsonb_typeof(${table.templateFields}) = 'object' and not jsonb_path_exists(${table.templateFields}, '$.* ? (@.type() != "string")')`,
    ),
    check(
      "product_collections_check",
      sql`array_position(${table.collections}, null) is null`,
    ),
    check(
      "product_tags_check",
      sql`jsonb_typeof(${table.tags}) = 'array' and not jsonb_path_exists(${table.tags}, '$[*] ? (@.type() != "string")')`,
    ),
  ],
);

export type InsertProduct = InferInsertModel<typeof productTable>;
export type SelectProduct = InferSelectModel<typeof productTable>;
