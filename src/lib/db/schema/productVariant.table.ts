import {
  boolean,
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
import { productTable } from "./product.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/** A variant's option values by option name, e.g. `{ color: "Black", size: "Small" }` */
export type VariantOptions = Record<string, string>;

/**
 * One sellable combination of a product's options (color, size, ...).
 *
 * `price` and `cost_price` are optional overrides: a null value falls back to
 * the product's `unit_price` / `cost_price`, so a price change on the product
 * reaches every variant that does not set its own. `sku` is not unique: sales
 * channels reuse one SKU across variants that differ only in a free option
 * such as color. A product's options identify its variant, so they are unique
 * per product. `supplier_sku` is the supplier's code for this exact variant
 * (the supplier itself is the product's)
 */
export const productVariantTable = pgTable(
  "product_variant",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    productId: uuid("product_id")
      .notNull()
      .references(() => productTable.id, { onDelete: "cascade" }),
    sku: text(),
    options: jsonb().$type<VariantOptions>().notNull().default({}),
    price: numeric({ precision: 12, scale: 2 }),
    costPrice: numeric("cost_price", { precision: 12, scale: 2 }),
    supplierSku: text("supplier_sku"),
    quantity: integer().notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    position: integer().notNull().default(0),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("product_variant_organization_id_idx").on(table.organizationId),
    index("product_variant_product_id_idx").on(table.productId),
    index("product_variant_organization_id_sku_idx").on(
      table.organizationId,
      table.sku,
    ),
    uniqueIndex("product_variant_product_id_options_idx").on(
      table.productId,
      table.options,
    ),
  ],
);

export type InsertProductVariant = InferInsertModel<typeof productVariantTable>;
export type SelectProductVariant = InferSelectModel<typeof productVariantTable>;
