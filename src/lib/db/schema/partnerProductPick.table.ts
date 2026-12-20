import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { partnerTable } from "./partner.table";
import { productTable } from "./product.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const PARTNER_PRODUCT_PICK_KINDS = [
  "collection",
  "category",
  "product",
] as const;

/**
 * A rule for the products a partner's site features (their product feed,
 * lib/partners/feed). A rule, not a frozen list: `collection` picks every
 * product in one of the workspace's collections, `category` every product in
 * a category (either of its two), and `product` one product. A product that
 * starts matching a rule joins the feed on its own. `value` is the collection
 * or category name, matched without regard to case; a product pick names its
 * product instead
 */
export const partnerProductPickTable = pgTable(
  "partner_product_pick",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "cascade" }),
    kind: text().$type<(typeof PARTNER_PRODUCT_PICK_KINDS)[number]>().notNull(),
    value: text(),
    productId: uuid("product_id").references(() => productTable.id, {
      onDelete: "cascade",
    }),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_product_pick_organization_id_idx").on(table.organizationId),
    index("partner_product_pick_partner_id_idx").on(table.partnerId),
    index("partner_product_pick_product_id_idx").on(table.productId),
    uniqueIndex("partner_product_pick_partner_value_idx").on(
      table.partnerId,
      table.kind,
      sql`lower(${table.value})`,
    ),
    uniqueIndex("partner_product_pick_partner_product_idx").on(
      table.partnerId,
      table.productId,
    ),
    check(
      "partner_product_pick_kind_check",
      sql`${table.kind} in ('collection','category','product')`,
    ),
    check(
      "partner_product_pick_target_check",
      sql`case when ${table.kind} = 'product' then ${table.productId} is not null and ${table.value} is null else ${table.productId} is null and ${table.value} is not null and ${table.value} = trim(${table.value}) and length(${table.value}) between 1 and 80 end`,
    ),
  ],
);

export type InsertPartnerProductPick = InferInsertModel<
  typeof partnerProductPickTable
>;
export type SelectPartnerProductPick = InferSelectModel<
  typeof partnerProductPickTable
>;
