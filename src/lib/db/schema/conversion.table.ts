import { sql } from "drizzle-orm";
import {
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
import { partnerProgramTable } from "./partnerProgram.table";
import { referralCodeTable } from "./referralCode.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const CONVERSION_STATES = ["counted", "review", "excluded"] as const;
export const CONVERSION_REVIEW_REASONS = [
  "adjusted",
  "cancelled",
  "refunded",
  "self_referral",
  "currency",
  "partner_paused",
] as const;

/** Order facts kept for review, as the channel reports them (no buyer data) */
export type ConversionFacts = {
  orderValue: number;
  discount: number;
  orderTotal: number;
  adjustedTotal: number | null;
  /** Absent on conversions imported before these were kept, null when the export had no such column */
  shipping?: number | null;
  shippingDiscount?: number | null;
  salesTax?: number | null;
};

/**
 * One sale attributed to a partner (Partners module), e.g. an Etsy order that
 * used their coupon code. Written only by the partner ledger
 * (lib/partners/store): read-only over the generated CRUD. Only `counted`
 * conversions earn commission and count toward levels; `review` ones wait for
 * a human, who counts or excludes them; `excluded` ones were excluded by a
 * human, or by an import when Etsy shows the order fully refunded or
 * cancelled. Never holds buyer names, emails or
 * addresses
 */
export const conversionTable = pgTable(
  "conversion",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    programId: uuid("program_id")
      .notNull()
      .references(() => partnerProgramTable.id, { onDelete: "restrict" }),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "restrict" }),
    referralCodeId: uuid("referral_code_id").references(
      () => referralCodeTable.id,
      { onDelete: "set null" },
    ),
    /** The code as the buyer used it, kept if the referral code goes */
    code: text().notNull(),
    channel: text().$type<"etsy">().notNull().default("etsy"),
    source: text().$type<"csv">().notNull().default("csv"),
    attribution: text().$type<"code">().notNull().default("code"),
    /** The channel's order id (Etsy receipt id) */
    externalOrderId: text("external_order_id").notNull(),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    /** Item total after the coupon, no shipping or tax; a human may correct it */
    baseAmount: numeric("base_amount", { precision: 12, scale: 2 }).notNull(),
    currency: text().notNull(),
    state: text().$type<(typeof CONVERSION_STATES)[number]>().notNull(),
    /**
     * Why the last import held it for review (or, when excluded by an import,
     * refunded or cancelled); kept after a human decides
     */
    reviewReason:
      text("review_reason").$type<(typeof CONVERSION_REVIEW_REASONS)[number]>(),
    /** User id of whoever counted or excluded it */
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    note: text(),
    facts: jsonb().$type<ConversionFacts>().notNull().default(sql`'{}'::jsonb`),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("conversion_organization_channel_order_idx").on(
      table.organizationId,
      table.channel,
      table.externalOrderId,
    ),
    index("conversion_partner_id_idx").on(table.partnerId),
    index("conversion_program_id_idx").on(table.programId),
    index("conversion_referral_code_id_idx").on(table.referralCodeId),
    index("conversion_occurred_on_idx").on(table.occurredOn),
    index("conversion_state_idx").on(table.state),
    check("conversion_channel_check", sql`${table.channel} in ('etsy')`),
    check("conversion_source_check", sql`${table.source} in ('csv')`),
    check(
      "conversion_attribution_check",
      sql`${table.attribution} in ('code')`,
    ),
    check(
      "conversion_state_check",
      sql`${table.state} in ('counted','review','excluded')`,
    ),
    check(
      "conversion_review_reason_check",
      sql`${table.reviewReason} is null or ${table.reviewReason} in ('adjusted','cancelled','refunded','self_referral','currency','partner_paused')`,
    ),
    check(
      "conversion_review_has_reason_check",
      sql`${table.state} <> 'review' or ${table.reviewReason} is not null`,
    ),
    check("conversion_base_amount_check", sql`${table.baseAmount} >= 0`),
    check("conversion_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  ],
);

export type InsertConversion = InferInsertModel<typeof conversionTable>;
export type SelectConversion = InferSelectModel<typeof conversionTable>;
