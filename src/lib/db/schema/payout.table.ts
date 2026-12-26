import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  jsonb,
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
import type { StatementFacts } from "lib/partners/emails";

export const PAYOUT_ORIGINS = ["mantle", "phase0"] as const;

/**
 * A payment's statement lines as they stood when it was recorded: the
 * commissions it paid, and the paid commissions taken off it, each with the
 * commission it was. Kept on the payout so a later refund or chargeback
 * never changes a statement already sent, while the amount sent is fixed
 */
export interface PayoutStatementLines {
  orders: (StatementFacts["orders"][number] & { commissionId: string })[];
  clawbacks: (StatementFacts["clawbacks"][number] & {
    commissionId: string;
  })[];
}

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
    /**
     * Its statement's lines, kept when it is recorded (lib/partners/payouts);
     * null on a payment recorded before they were kept, whose statement is
     * built from its commissions instead
     */
    statementLines: jsonb("statement_lines").$type<PayoutStatementLines>(),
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
