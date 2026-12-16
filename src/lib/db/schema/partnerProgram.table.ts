import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const PARTNER_PROGRAM_STATUSES = ["active", "paused"] as const;

/**
 * A partner program: the terms every partner in it earns under (Partners
 * module). Its default commission rule lives in commission_rule
 */
export const partnerProgramTable = pgTable(
  "partner_program",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    name: text().notNull(),
    status: text()
      .$type<(typeof PARTNER_PROGRAM_STATUSES)[number]>()
      .notNull()
      .default("active"),
    currency: text().notNull().default("USD"),
    /** Days after a sale before its commission is approved */
    holdDays: integer("hold_days").notNull().default(30),
    /** Smallest balance paid out without an explicit amount */
    minimumPayout: numeric("minimum_payout", { precision: 12, scale: 2 })
      .notNull()
      .default("25.00"),
    /** Etsy shop name, for the partner's coupon link */
    etsyShop: text("etsy_shop"),
    /** Percent off the buyer gets with a partner's code */
    buyerDiscountPercent: integer("buyer_discount_percent")
      .notNull()
      .default(10),
    /** Partner agreement (markdown) */
    terms: text(),
    /** When Etsy orders were last imported (kept by the import) */
    lastImportAt: timestamp("last_import_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * Latest sale date in any imported Etsy export, coded or not: synced
     * coupon orders after it are not imported yet (kept by the import)
     */
    lastImportedOrderOn: date("last_imported_order_on", { mode: "string" }),
    /**
     * Day the monthly owner digest last went out (or was skipped with nothing
     * to say) for the program's workspace, so each month sends once
     */
    lastDigestOn: date("last_digest_on", { mode: "string" }),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_program_organization_id_idx").on(table.organizationId),
    check(
      "partner_program_status_check",
      sql`${table.status} in ('active','paused')`,
    ),
    check(
      "partner_program_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check("partner_program_hold_days_check", sql`${table.holdDays} >= 0`),
    check(
      "partner_program_minimum_payout_check",
      sql`${table.minimumPayout} >= 0`,
    ),
    check(
      "partner_program_buyer_discount_check",
      sql`${table.buyerDiscountPercent} between 0 and 100`,
    ),
  ],
);

export type InsertPartnerProgram = InferInsertModel<typeof partnerProgramTable>;
export type SelectPartnerProgram = InferSelectModel<typeof partnerProgramTable>;
