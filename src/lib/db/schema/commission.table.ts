import { sql } from "drizzle-orm";
import {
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
import { conversionTable } from "./conversion.table";
import { partnerTable } from "./partner.table";
import { payoutTable } from "./payout.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const COMMISSION_STATUSES = [
  "pending",
  "approved",
  "paid",
  "reversed",
] as const;
export const COMMISSION_REVERSAL_REASONS = [
  "refund",
  "adjusted",
  "fraud",
  "self_referral",
  "chargeback",
  "other",
] as const;

const timestamptz = (name: string) =>
  timestamp(name, { precision: 6, mode: "string", withTimezone: true });

/**
 * What a partner earns on one counted conversion (Partners module): one live
 * commission per conversion, plus any reversed ones before it. Written
 * only by the partner ledger (lib/partners/store): read-only over the
 * generated CRUD. A `pending` commission is re-rated as the partner's sales
 * change; an `approved` or `paid` one keeps its rate forever, and its amount
 * unless a partial refund lowers it, the difference then kept as a reversed
 * commission beside it
 */
export const commissionTable = pgTable(
  "commission",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    conversionId: uuid("conversion_id")
      .notNull()
      .references(() => conversionTable.id, { onDelete: "restrict" }),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "restrict" }),
    amount: numeric({ precision: 12, scale: 2 }).notNull(),
    /** Rate as a fraction, e.g. 0.1500 for 15% */
    rate: numeric({ precision: 5, scale: 4 }).notNull(),
    currency: text().notNull(),
    status: text()
      .$type<(typeof COMMISSION_STATUSES)[number]>()
      .notNull()
      .default("pending"),
    /** First day the commission can be approved (sale date plus hold days) */
    holdUntil: date("hold_until", { mode: "string" }).notNull(),
    approvedAt: timestamptz("approved_at"),
    paidAt: timestamptz("paid_at"),
    /** The payout that paid it; kept when a paid commission is reversed */
    payoutId: uuid("payout_id").references(() => payoutTable.id, {
      onDelete: "restrict",
    }),
    reversedAt: timestamptz("reversed_at"),
    reversalReason:
      text("reversal_reason").$type<
        (typeof COMMISSION_REVERSAL_REASONS)[number]
      >(),
    note: text(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    // One live commission per conversion; reversed ones stay as history, so a
    // sale counted again after a paid reversal earns a fresh commission
    uniqueIndex("commission_live_conversion_id_idx")
      .on(table.conversionId)
      .where(sql`${table.status} <> 'reversed'`),
    index("commission_conversion_idx").on(table.conversionId),
    index("commission_organization_id_idx").on(table.organizationId),
    index("commission_partner_id_idx").on(table.partnerId),
    index("commission_status_idx").on(table.status),
    index("commission_hold_until_idx").on(table.holdUntil),
    index("commission_payout_id_idx").on(table.payoutId),
    check(
      "commission_status_check",
      sql`${table.status} in ('pending','approved','paid','reversed')`,
    ),
    check(
      "commission_reversal_reason_check",
      sql`${table.reversalReason} is null or ${table.reversalReason} in ('refund','adjusted','fraud','self_referral','chargeback','other')`,
    ),
    check(
      "commission_reversed_has_reason_check",
      sql`${table.status} <> 'reversed' or ${table.reversalReason} is not null`,
    ),
    check(
      "commission_paid_has_payout_check",
      sql`${table.status} <> 'paid' or ${table.payoutId} is not null`,
    ),
    check("commission_amount_check", sql`${table.amount} >= 0`),
    check(
      "commission_rate_check",
      sql`${table.rate} > 0 and ${table.rate} <= 1`,
    ),
    check("commission_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  ],
);

export type InsertCommission = InferInsertModel<typeof commissionTable>;
export type SelectCommission = InferSelectModel<typeof commissionTable>;
