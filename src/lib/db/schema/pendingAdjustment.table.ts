import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/** The channels whose refunds and chargebacks arrive as events */
export const PENDING_ADJUSTMENT_CHANNELS = ["omni", "halo"] as const;

/** The latest refund reported on an order, as the channel reported it */
export type PendingRefund = {
  /** Cumulative refunded amount, in minor units */
  amountRefunded: number;
  /** What was charged, in minor units, when the channel reports it */
  amountCharged?: number;
  currency: string;
  fullyRefunded: boolean;
};

/** One chargeback's latest status on an order, as the processor reported it */
export type PendingDispute = {
  status: string;
  /** In minor units */
  amountDisputed: number;
  currency: string;
  /** ISO time the status was reported, so an older report never wins */
  reportedAt: string;
};

const timestamptz = (name: string) =>
  timestamp(name, { precision: 6, mode: "string", withTimezone: true });

/**
 * A refund, chargeback or cancellation that arrived before the sale it is
 * for was recorded (Partners module), e.g. a refund of an Omni invoice whose
 * paid event is still being retried. One per order: it holds the latest
 * cumulative refund, each chargeback's latest status, and whether the order
 * was cancelled, and is applied, then removed, when the sale is recorded, so
 * the sale ends as if the events had arrived in order
 * (lib/partners/pendingApply). It can only lower or undo a sale, never
 * credit one, and one no sale claims within 30 days (lib/partners/
 * pendingStore) is ignored and pruned. Holds order ids and amounts only, no
 * buyer data. Never exposed in GraphQL
 */
export const pendingAdjustmentTable = pgTable(
  "pending_adjustment",
  {
    id: uuid().primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    channel: text()
      .$type<(typeof PENDING_ADJUSTMENT_CHANNELS)[number]>()
      .notNull(),
    /** The channel's order id (Omni invoice id, Halo order id) */
    externalOrderId: text("external_order_id").notNull(),
    refund: jsonb().$type<PendingRefund>(),
    disputes: jsonb()
      .$type<Record<string, PendingDispute>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    /** Halo orders only: when the order's cancellation arrived */
    cancelledAt: timestamptz("cancelled_at"),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex("pending_adjustment_organization_channel_order_idx").on(
      table.organizationId,
      table.channel,
      table.externalOrderId,
    ),
    index("pending_adjustment_updated_at_idx").on(table.updatedAt),
    check(
      "pending_adjustment_channel_check",
      sql`${table.channel} in ('omni','halo')`,
    ),
  ],
);

export type InsertPendingAdjustment = InferInsertModel<
  typeof pendingAdjustmentTable
>;
export type SelectPendingAdjustment = InferSelectModel<
  typeof pendingAdjustmentTable
>;
