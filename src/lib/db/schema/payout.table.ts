import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { partnerTable } from "./partner.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const PAYOUT_ORIGINS = ["mantle", "phase0"] as const;

/**
 * A payment made to a partner outside Mantle (Partners module), recorded with
 * its reference. Written only by the partner ledger (lib/partners/payouts):
 * read-only over the generated CRUD. A voided payout no longer counts, and
 * its commissions return to approved
 */
export const payoutTable = pgTable(
  "payout",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "restrict" }),
    amount: numeric({ precision: 12, scale: 2 }).notNull(),
    currency: text().notNull(),
    paidOn: date("paid_on", { mode: "string" }).notNull(),
    /** How it was paid, e.g. PayPal */
    method: text(),
    /** The payment's reference, e.g. a PayPal transaction id */
    reference: text(),
    note: text(),
    /** User id of whoever recorded it */
    recordedBy: text("recorded_by"),
    origin: text()
      .$type<(typeof PAYOUT_ORIGINS)[number]>()
      .notNull()
      .default("mantle"),
    /** Whoever recorded it confirmed the partner's posts disclose that they earn */
    disclosureChecked: boolean("disclosure_checked").notNull().default(false),
    /**
     * When the partner's statement of this payment was sent; null until it
     * is, so an unsent statement can be resent and the owner is told
     */
    statementSentAt: timestamp("statement_sent_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    voidedAt: timestamp("voided_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    voidReason: text("void_reason"),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("payout_organization_id_idx").on(table.organizationId),
    index("payout_partner_id_idx").on(table.partnerId),
    check("payout_amount_check", sql`${table.amount} > 0`),
    check("payout_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("payout_origin_check", sql`${table.origin} in ('mantle','phase0')`),
  ],
);

export type InsertPayout = InferInsertModel<typeof payoutTable>;
export type SelectPayout = InferSelectModel<typeof payoutTable>;
