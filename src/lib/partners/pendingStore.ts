/**
 * Refunds, chargebacks and cancellations that arrive before the sale they
 * are for (see pendingAdjustmentTable). A channel's events can arrive out of
 * order: a payment processor may retry a paid event for hours while the
 * refund or dispute on it goes straight through. Each such report is kept
 * here by its order, and ./pendingApply applies it when the sale is
 * recorded. A kept report can only lower or undo a sale, never credit one,
 * and one no sale claims within PENDING_ADJUSTMENT_DAYS is ignored and
 * pruned. Every function runs inside the partner ledger lock
 * (./store withPartnersLock), so a report and its sale never interleave
 */

import { and, eq, lt, sql } from "drizzle-orm";

import { pendingAdjustmentTable } from "lib/db/schema";
import { now } from "./store";

import type { ChannelDb } from "lib/channels/store";
import type {
  PENDING_ADJUSTMENT_CHANNELS,
  PendingDispute,
  PendingRefund,
} from "lib/db/schema";
import type { LedgerTx } from "./store";

/**
 * Days a kept report waits for its sale. Well past how long a processor or
 * Vortex retries an event, so a sale that arrives later is no late delivery
 */
const PENDING_ADJUSTMENT_DAYS = 30;

/** The order a kept report is for */
export interface PendingKey {
  organizationId: string;
  channel: (typeof PENDING_ADJUSTMENT_CHANNELS)[number];
  externalOrderId: string;
}

/** What is kept for an order */
export interface PendingAdjustment {
  refund: PendingRefund | null;
  disputes: Record<string, PendingDispute>;
  cancelledAt: string | null;
}

const matches = (key: PendingKey) =>
  and(
    eq(pendingAdjustmentTable.organizationId, key.organizationId),
    eq(pendingAdjustmentTable.channel, key.channel),
    eq(pendingAdjustmentTable.externalOrderId, key.externalOrderId),
  );

/** Reports kept longer than PENDING_ADJUSTMENT_DAYS no longer count */
const isStale = (updatedAt: string | null, at = Date.now()) =>
  updatedAt === null ||
  at - Date.parse(updatedAt) > PENDING_ADJUSTMENT_DAYS * 24 * 60 * 60 * 1000;

const EMPTY: PendingAdjustment = {
  refund: null,
  disputes: {},
  cancelledAt: null,
};

/** What is kept for an order, empty when nothing (still current) is */
export const loadPendingAdjustment = async (
  tx: LedgerTx,
  key: PendingKey,
): Promise<PendingAdjustment> => {
  const [row] = await tx
    .select()
    .from(pendingAdjustmentTable)
    .where(matches(key));

  if (!row || isStale(row.updatedAt)) return EMPTY;

  return {
    refund: row.refund,
    disputes: row.disputes,
    cancelledAt: row.cancelledAt,
  };
};

/** Keep `adjustment` for an order, replacing what was kept */
export const savePendingAdjustment = async (
  tx: LedgerTx,
  key: PendingKey,
  adjustment: PendingAdjustment,
): Promise<void> => {
  const values = {
    refund: adjustment.refund,
    disputes: adjustment.disputes,
    cancelledAt: adjustment.cancelledAt,
    updatedAt: now(),
  };

  await tx
    .insert(pendingAdjustmentTable)
    .values({ ...key, ...values })
    .onConflictDoUpdate({
      target: [
        pendingAdjustmentTable.organizationId,
        pendingAdjustmentTable.channel,
        pendingAdjustmentTable.externalOrderId,
      ],
      set: values,
    });
};

/**
 * Remove and return what was kept for an order as its sale is recorded,
 * null when nothing (still current) was
 */
export const takePendingAdjustment = async (
  tx: LedgerTx,
  key: PendingKey,
): Promise<PendingAdjustment | null> => {
  const [row] = await tx
    .delete(pendingAdjustmentTable)
    .where(matches(key))
    .returning();

  if (!row || isStale(row.updatedAt)) return null;

  return {
    refund: row.refund,
    disputes: row.disputes,
    cancelledAt: row.cancelledAt,
  };
};

/**
 * Remove every report no sale claimed within PENDING_ADJUSTMENT_DAYS, in
 * every workspace. Returns how many were removed
 */
export const prunePendingAdjustments = async (
  db: ChannelDb,
): Promise<number> => {
  const removed = await db
    .delete(pendingAdjustmentTable)
    .where(
      lt(
        pendingAdjustmentTable.updatedAt,
        sql`now() - make_interval(days => ${PENDING_ADJUSTMENT_DAYS})`,
      ),
    )
    .returning({ id: pendingAdjustmentTable.id });

  return removed.length;
};
