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
  timestamp,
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
 *
 * The `print_file_*` columns and `supplier_file_id` are TEMPORARY until
 * Foundry: they record the print file (STL) the variant is manufactured from,
 * stored in Mantle's private print files bucket (see lib/printFiles). Foundry
 * becomes the home for model files; once it can hold them, these columns are
 * replaced by a reference to a Foundry model version and the bucket is
 * deleted. See plans/2026-12-10-matterforge-model-files-roadmap.md (phase 1).
 * They are all set together or all null, written only by
 * `bun print-files:upload`, and the key always sits under the variant's own
 * workspace and id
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
    /**
     * TEMPORARY until Foundry (see the table comment): object key of the
     * variant's print file, `<organization_id>/variants/<variant_id>/<sha256>.stl`
     */
    printFileKey: text("print_file_key"),
    /** TEMPORARY until Foundry: lowercase hex SHA-256 of the print file */
    printFileSha256: text("print_file_sha256"),
    /** TEMPORARY until Foundry: print file size in bytes */
    printFileSizeBytes: integer("print_file_size_bytes"),
    /** TEMPORARY until Foundry: the print file's original filename */
    printFileName: text("print_file_name"),
    /** TEMPORARY until Foundry: when the current print file was uploaded */
    printFileUploadedAt: timestamp("print_file_uploaded_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * TEMPORARY until Foundry: the manufacturing supplier's id for the current
     * print file (the Slant 3D file id). Not `supplier_sku`: that is the
     * supplier's stable code for the variant itself, while this id names one
     * uploaded version of the file, so it is cleared whenever the print file
     * changes and must be uploaded to the supplier again
     */
    supplierFileId: text("supplier_file_id"),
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
    // TEMPORARY until Foundry: a print file is recorded whole or not at all
    check(
      "product_variant_print_file_complete_check",
      sql`num_nulls(${table.printFileKey}, ${table.printFileSha256}, ${table.printFileSizeBytes}, ${table.printFileName}, ${table.printFileUploadedAt}) in (0, 5)`,
    ),
    // TEMPORARY until Foundry: the key is always under the variant's own
    // workspace and id, so a row can never point at another workspace's file
    check(
      "product_variant_print_file_key_check",
      sql`${table.printFileKey} is null or starts_with(${table.printFileKey}, ${table.organizationId} || '/variants/' || ${table.id}::text || '/')`,
    ),
    check(
      "product_variant_print_file_sha256_check",
      sql`${table.printFileSha256} is null or ${table.printFileSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "product_variant_print_file_size_bytes_check",
      sql`${table.printFileSizeBytes} is null or ${table.printFileSizeBytes} >= 0`,
    ),
  ],
);

export type InsertProductVariant = InferInsertModel<typeof productVariantTable>;
export type SelectProductVariant = InferSelectModel<typeof productVariantTable>;
