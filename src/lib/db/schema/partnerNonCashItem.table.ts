import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { partnerTable } from "./partner.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/** What a partner was given: free products, or free access to a paid plan */
export const PARTNER_NON_CASH_ITEM_KINDS = ["product", "plan_access"] as const;

/**
 * Something of value a partner was given instead of cash (Partners module),
 * such as free products to feature or free access to a paid plan, at its
 * regular retail price in the program's currency. Kept for tax reporting:
 * its value counts toward what the partner was paid in the year it was given
 * (the January 1099-NEC list, lib/partners/notify). Owners and admins add,
 * correct and remove items over the generated CRUD; the partner is set once
 */
export const partnerNonCashItemTable = pgTable(
  "partner_non_cash_item",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "restrict" }),
    kind: text()
      .$type<(typeof PARTNER_NON_CASH_ITEM_KINDS)[number]>()
      .notNull(),
    /** What it was, e.g. "Starter kit" or "Pro plan, 12 months" */
    description: text().notNull(),
    /** Its regular retail price, in the program's currency */
    retailValue: numeric("retail_value", { precision: 12, scale: 2 }).notNull(),
    givenOn: date("given_on", { mode: "string" }).notNull(),
    note: text(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_non_cash_item_organization_id_idx").on(table.organizationId),
    index("partner_non_cash_item_partner_id_idx").on(table.partnerId),
    check(
      "partner_non_cash_item_kind_check",
      sql`${table.kind} in ('product','plan_access')`,
    ),
    check(
      "partner_non_cash_item_description_check",
      sql`${table.description} = trim(${table.description}) and length(${table.description}) between 1 and 200`,
    ),
    check(
      "partner_non_cash_item_retail_value_check",
      sql`${table.retailValue} > 0`,
    ),
  ],
);

export type InsertPartnerNonCashItem = InferInsertModel<
  typeof partnerNonCashItemTable
>;
export type SelectPartnerNonCashItem = InferSelectModel<
  typeof partnerNonCashItemTable
>;
