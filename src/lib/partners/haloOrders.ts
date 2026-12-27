/**
 * Halo store orders for a partner program that sells on Halo: an order
 * confirmed with a partner's code becomes a conversion the partner ledger
 * (./store) commissions at the partner's rate on the items the code covers
 * after their discount (no shipping or tax), held for the program's hold
 * days. A code scoped in Halo to some products leaves the rest of the cart
 * earning nothing; an order that does not say which items the code covers
 * waits for review (reason `coverage_unknown`) on its whole item subtotal
 * after the discount, since some of its items may not earn. A
 * cancelled or fully refunded order is excluded and its commission reversed
 * (a paid one too, netted from the next payout); a partly refunded one earns
 * on what is left, as with Omni invoices. One that arrives before its
 * order's confirmation is kept and applied when the order is recorded.
 * Amounts arrive in the currency's minor units.
 *
 * The program is the one naming the order's Halo store
 * (`partner_program.halo_store_id`) in the store's own workspace, so a
 * program elsewhere naming the same store never sees its orders. A partner
 * buying with their own code is policed by the agreement, not here.
 *
 * Fed by POST /webhooks/halo-partners (./haloPartnersWebhook). Every write is
 * idempotent on the Halo order id
 */

import { and, eq } from "drizzle-orm";

import {
  conversionTable,
  partnerProgramTable,
  partnerTable,
  referralCodeTable,
} from "lib/db/schema";
import { localDay } from "lib/time/localDay";
import { recordChannelRefund } from "./omniReferrals";
import { applyPendingAdjustment } from "./pendingApply";
import { loadPendingAdjustment, savePendingAdjustment } from "./pendingStore";
import { minorToCents } from "./recurring";
import { applyCancel } from "./refunds";
import {
  fromCents,
  loadProgramContext,
  recordLateUses,
  reratePartner,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type { RefundOutcome } from "./refunds";
import type { CommissionEvent } from "./store";

/** Conversions of Halo orders live on their own channel */
const CHANNEL = "halo";

/** The program running on a Halo store, null when none does */
export const findHaloProgram = async (
  db: ChannelDb,
  organizationId: string,
  storeId: string,
): Promise<{ id: string } | null> => {
  const [program] = await db
    .select({ id: partnerProgramTable.id })
    .from(partnerProgramTable)
    .where(
      and(
        eq(partnerProgramTable.organizationId, organizationId),
        eq(partnerProgramTable.haloStoreId, storeId),
      ),
    );

  return program ?? null;
};

/**
 * The workspace that recorded a Halo order as a sale, null when none did.
 * Halo order ids are unique across Halo and only the order's store's own
 * workspace records its sales, so at most one does; more than one is never
 * guessed between
 */
export const findHaloSaleWorkspace = async (
  db: ChannelDb,
  orderId: string,
): Promise<string | null> => {
  const rows = await db
    .selectDistinct({ organizationId: conversionTable.organizationId })
    .from(conversionTable)
    .where(
      and(
        eq(conversionTable.channel, CHANNEL),
        eq(conversionTable.externalOrderId, orderId),
      ),
    )
    .limit(2);

  return rows.length === 1 ? (rows[0]?.organizationId ?? null) : null;
};

/** One order line as Halo applied the order's code to it */
export interface HaloOrderLine {
  /** The code covers this line */
  discountApplied: boolean;
  /** Line total before the discount, in minor units */
  total: number;
  /** This line's part of the order's discount, in minor units */
  discountAmount: number;
}

export interface HaloOrderInput {
  orderId: string;
  /** The discount code the buyer applied, as entered */
  code: string;
  /** Uppercase ISO 4217 */
  currency: string;
  /** Item subtotal before the discount, in minor units */
  subtotal: number;
  /** Item discount, in minor units */
  discountTotal: number;
  shippingTotal: number;
  taxTotal: number;
  /** What the buyer paid, in minor units */
  total: number;
  /**
   * The order's lines with the code's coverage, or null when the order does
   * not say (an order placed before Halo recorded it, or one from a sales
   * channel)
   */
  lines: HaloOrderLine[] | null;
  /** When Halo confirmed the order (not when the event arrived), ISO time */
  confirmedAt: string;
}

/**
 * What an order's commission is worked out on, in minor units, and what the
 * lines the code does not cover sold for (null when the order does not say).
 * The covered lines after their discount when the order names them, so items
 * the code leaves out earn nothing; otherwise the whole item subtotal after
 * the discount, for a human to review. Never shipping or tax
 */
const haloCommissionBase = (
  input: Pick<HaloOrderInput, "subtotal" | "discountTotal" | "lines">,
): { base: number; notCovered: number | null } => {
  if (!input.lines)
    return {
      base: Math.max(0, input.subtotal - input.discountTotal),
      notCovered: null,
    };

  const sold = (line: HaloOrderLine) =>
    Math.max(0, line.total - line.discountAmount);
  const sum = (lines: HaloOrderLine[]) =>
    lines.reduce((acc, line) => acc + sold(line), 0);

  return {
    base: sum(input.lines.filter((line) => line.discountApplied)),
    notCovered: sum(input.lines.filter((line) => !line.discountApplied)),
  };
};

export type HaloOrderOutcome =
  | "unknown_code"
  | "other_program"
  | "before_start"
  | "partner_inactive"
  | "late_use"
  | "duplicate"
  | "credited"
  | "review";

/** Minor units as the ledger's dollars */
const toAmount = (minor: number, currency: string) =>
  minorToCents(minor, currency) / 100;

/**
 * Credit a confirmed Halo order that used a partner's code. The code is
 * matched case-insensitively to the codes of the program's partners; any
 * other code (a store-wide promotion, another program's partner) is skipped.
 * The order becomes a conversion on its day in the workspace's time zone and
 * the ledger re-rates the partner, which creates its pending commission. An
 * order before the partner started, or while they were not approved yet,
 * earns nothing; one using a switched-off code or after the partner ended is
 * kept as a late use of the code. An order in another currency, one that
 * does not say which items the code covers, or one placed while the partner
 * is paused waits for review. A cancellation, refund or chargeback that
 * arrived before the order is applied right after it is credited
 * (./pendingApply). Delivered again, nothing changes
 */
export const recordHaloOrder = (
  db: ChannelDb,
  organizationId: string,
  programId: string,
  input: HaloOrderInput,
): Promise<{ outcome: HaloOrderOutcome; events: CommissionEvent[] }> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const none = (outcome: HaloOrderOutcome) => ({ outcome, events: [] });

    const [existing] = await tx
      .select({ id: conversionTable.id })
      .from(conversionTable)
      .where(
        and(
          eq(conversionTable.organizationId, organizationId),
          eq(conversionTable.channel, CHANNEL),
          eq(conversionTable.externalOrderId, input.orderId),
        ),
      );
    if (existing) return none("duplicate");

    const [match] = await tx
      .select({
        referralCodeId: referralCodeTable.id,
        code: referralCodeTable.code,
        active: referralCodeTable.active,
        partnerId: partnerTable.id,
        programId: partnerTable.programId,
      })
      .from(referralCodeTable)
      .innerJoin(partnerTable, eq(partnerTable.id, referralCodeTable.partnerId))
      .where(
        and(
          eq(referralCodeTable.organizationId, organizationId),
          eq(referralCodeTable.code, input.code.trim().toUpperCase()),
        ),
      );

    if (!match) return none("unknown_code");
    if (match.programId !== programId) return none("other_program");

    const context = await loadProgramContext(tx, organizationId, programId);
    const partner = context.partners.find((p) => p.id === match.partnerId);
    const day = localDay(context.program.timeZone, new Date(input.confirmedAt));

    if (!partner || day < partner.startedOn) return none("before_start");
    if (partner.status === "applied") return none("partner_inactive");

    if (!match.active || (partner.endedOn !== null && day > partner.endedOn)) {
      await recordLateUses(tx, [
        {
          referralCodeId: match.referralCodeId,
          code: match.code,
          partnerId: match.partnerId,
          externalOrderId: input.orderId,
          saleDate: day,
        },
      ]);
      return none("late_use");
    }

    const currency = input.currency.toUpperCase();
    const reviewReason =
      currency !== context.program.currency
        ? ("currency" as const)
        : input.lines === null
          ? ("coverage_unknown" as const)
          : partner.pausedOn !== null && day >= partner.pausedOn
            ? ("partner_paused" as const)
            : null;
    const { base, notCovered } = haloCommissionBase(input);
    const baseCents = minorToCents(base, currency);

    await tx
      .insert(conversionTable)
      .values({
        organizationId,
        programId,
        partnerId: match.partnerId,
        referralCodeId: match.referralCodeId,
        code: match.code,
        channel: CHANNEL,
        source: "event",
        attribution: "code",
        externalOrderId: input.orderId,
        occurredOn: day,
        baseAmount: fromCents(baseCents),
        currency,
        state: reviewReason ? "review" : "counted",
        reviewReason,
        facts: {
          orderValue: toAmount(input.subtotal, currency),
          discount: toAmount(input.discountTotal, currency),
          orderTotal: toAmount(input.total, currency),
          adjustedTotal: null,
          shipping: toAmount(input.shippingTotal, currency),
          salesTax: toAmount(input.taxTotal, currency),
          ...(notCovered !== null
            ? { notCovered: toAmount(notCovered, currency) }
            : {}),
        },
      })
      .onConflictDoNothing();

    const events = await reratePartner(tx, context, match.partnerId);

    return {
      outcome: reviewReason ? "review" : "credited",
      events: [
        ...events,
        ...(await applyPendingAdjustment(tx, {
          organizationId,
          channel: CHANNEL,
          externalOrderId: input.orderId,
        })),
      ],
    };
  });

/**
 * Undo a cancelled Halo order's credit: the conversion is excluded (reason
 * `cancelled`) and its commission reversed, a paid one too (it nets against
 * the partner's next payout), clearing a human's earlier decision. An order
 * already excluded changes nothing. One not recorded as a sale yet (its
 * confirmation still on its way) is kept for it (outcome `pending`,
 * ./pendingStore) and excluded when the sale is recorded
 */
export const recordHaloOrderCancelled = (
  db: ChannelDb,
  organizationId: string,
  orderId: string,
  /** When the order was cancelled, ISO time */
  cancelledAt: string,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const [conversion] = await tx
      .select()
      .from(conversionTable)
      .where(
        and(
          eq(conversionTable.organizationId, organizationId),
          eq(conversionTable.channel, CHANNEL),
          eq(conversionTable.externalOrderId, orderId),
        ),
      );

    if (conversion) return applyCancel(tx, organizationId, conversion);

    const key = {
      organizationId,
      channel: CHANNEL,
      externalOrderId: orderId,
    } as const;
    const kept = await loadPendingAdjustment(tx, key);
    if (!kept.cancelledAt)
      await savePendingAdjustment(tx, key, { ...kept, cancelledAt });

    return { outcome: "pending", events: [] };
  });

export interface HaloRefundInput {
  orderId: string;
  /** Cumulative refunded amount on the order's payment, in minor units */
  refundedAmount: number;
  currency: string;
  /** The whole payment was refunded */
  full: boolean;
}

/**
 * Undo a refunded Halo order's credit: a full refund excludes it and
 * reverses its commission, a partial one earns on what is left when the
 * order paid for nothing but the covered items, and otherwise waits for
 * review (see recordChannelRefund)
 */
export const recordHaloRefund = (
  db: ChannelDb,
  organizationId: string,
  input: HaloRefundInput,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> =>
  recordChannelRefund(db, organizationId, {
    channel: CHANNEL,
    externalOrderId: input.orderId,
    amountRefunded: input.refundedAmount,
    currency: input.currency,
    fullyRefunded: input.full,
  });
