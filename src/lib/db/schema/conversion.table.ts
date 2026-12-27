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
/**
 * Where a sale happened: an Etsy order, a paid Omni subscription invoice, or
 * a Halo store order
 */
export const CONVERSION_CHANNELS = ["etsy", "omni", "halo"] as const;
/** How it reached Mantle: an uploaded export, or an event from another product */
export const CONVERSION_SOURCES = ["csv", "event"] as const;
/** What credited the partner: a coupon code, or a referral link */
export const CONVERSION_ATTRIBUTIONS = ["code", "link"] as const;
export const CONVERSION_REVIEW_REASONS = [
  "adjusted",
  "cancelled",
  "refunded",
  "self_referral",
  "currency",
  "partner_paused",
  "disputed",
  "coverage_unknown",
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
  /**
   * Omni invoices only: what was refunded and charged so far on the charge
   * that paid the invoice (cumulative, as Stripe reports them)
   */
  refunded?: number | null;
  charged?: number | null;
  /**
   * Omni invoices and Halo orders: the base before any partial refund, kept
   * once a partial refund rebases the conversion, so each later refund is
   * worked out from it
   */
  creditedBase?: number | null;
  /**
   * Halo orders only: what the items the code does not cover sold for, which
   * earns no commission. Absent when the order did not say which items the
   * code covers
   */
  notCovered?: number | null;
  /**
   * Omni invoices and Halo orders: chargebacks on the payment, by the
   * processor's dispute id, each with its latest status as the processor
   * names it, the amount disputed, and when that status was reported
   */
  disputes?: Record<string, ConversionDispute>;
};

/** One chargeback on a conversion's payment, as last reported */
export type ConversionDispute = {
  status: string;
  amountDisputed: number;
  /** ISO time the status was reported, so an older report never wins */
  reportedAt: string;
};

/**
 * One sale attributed to a partner (Partners module), e.g. an Etsy order that
 * used their coupon code, or a paid Omni invoice of a customer who signed up
 * through their link (lib/partners/omniReferrals). Written only by the partner ledger
 * (lib/partners/store): read-only over the generated CRUD. Only `counted`
 * conversions earn commission and count toward levels; `review` ones wait for
 * a human, who counts or excludes them; `excluded` ones were excluded by a
 * human, by an import when Etsy shows the order fully refunded or
 * cancelled, or when its payment is refunded in full or lost to a
 * chargeback; one with an open chargeback waits in review (`disputed`).
 * Never holds buyer names, emails or addresses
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
    channel: text()
      .$type<(typeof CONVERSION_CHANNELS)[number]>()
      .notNull()
      .default("etsy"),
    source: text()
      .$type<(typeof CONVERSION_SOURCES)[number]>()
      .notNull()
      .default("csv"),
    attribution: text()
      .$type<(typeof CONVERSION_ATTRIBUTIONS)[number]>()
      .notNull()
      .default("code"),
    /** The channel's order id (Etsy receipt id, Omni invoice id, Halo order id) */
    externalOrderId: text("external_order_id").notNull(),
    occurredOn: date("occurred_on", { mode: "string" }).notNull(),
    /**
     * Item total after the coupon (on a Halo order, of the items the code
     * covers), no shipping or tax; a human may correct it
     */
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
    check(
      "conversion_channel_check",
      sql`${table.channel} in ('etsy','omni','halo')`,
    ),
    check("conversion_source_check", sql`${table.source} in ('csv','event')`),
    check(
      "conversion_attribution_check",
      sql`${table.attribution} in ('code','link')`,
    ),
    check(
      "conversion_state_check",
      sql`${table.state} in ('counted','review','excluded')`,
    ),
    check(
      "conversion_review_reason_check",
      sql`${table.reviewReason} is null or ${table.reviewReason} in ('adjusted','cancelled','refunded','self_referral','currency','partner_paused','disputed','coverage_unknown')`,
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
