/**
 * Refunds and cancellations of a recorded sale on a channel that reports
 * them as events (Omni invoices, Halo orders), applied to its conversion
 * inside the partner ledger lock. Reached when the report arrives after the
 * sale (./omniReferrals recordChannelRefund, ./haloOrders
 * recordHaloOrderCancelled), or when the sale arrives after a kept report
 * (./pendingApply)
 */

import { eq } from "drizzle-orm";

import { conversionTable } from "lib/db/schema";
import { minorToCents } from "./recurring";
import {
  fromCents,
  loadProgramContext,
  now,
  rebaseFrozenCommission,
  reratePartner,
  reverseCommission,
  toCents,
} from "./store";

import type {
  ConversionFacts,
  PendingRefund,
  SelectConversion,
} from "lib/db/schema";
import type { CommissionEvent, LedgerTx } from "./store";

export type RefundOutcome =
  | "not_credited"
  | "pending"
  | "unchanged"
  | "excluded"
  | "reduced"
  | "review";

/**
 * The base a partly refunded order earns on, in cents: its credited base in
 * the share of the charge not refunded (the refund taken evenly across the
 * items, shipping and tax it paid for), or null when what was charged is
 * unknown
 */
const remainingBaseCents = (
  creditedBaseCents: number,
  chargedCents: number,
  refundedCents: number,
): number | null => {
  if (chargedCents <= 0) return null;

  const kept = Math.max(0, chargedCents - refundedCents);

  return Math.round((creditedBaseCents * kept) / chargedCents);
};

/**
 * Whether refund report `next` says more than `kept`: a full refund after a
 * partial one, or a larger cumulative amount. Refunded amounts only grow, so
 * an older report never undoes a newer one
 */
export const refundSupersedes = (
  kept: PendingRefund | null,
  next: PendingRefund,
): boolean => {
  if (!kept) return true;
  if (kept.fullyRefunded) return false;
  if (next.fullyRefunded) return true;

  return (
    minorToCents(next.amountRefunded, next.currency) >
    minorToCents(kept.amountRefunded, kept.currency)
  );
};

/**
 * Apply a refund to a recorded sale (see ./omniReferrals
 * recordChannelRefund for the rules)
 */
export const applyRefund = async (
  tx: LedgerTx,
  organizationId: string,
  conversion: SelectConversion,
  input: PendingRefund,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> => {
  const refundedCents = minorToCents(input.amountRefunded, input.currency);
  const previousCents = Math.round((conversion.facts.refunded ?? 0) * 100);
  const chargedCents =
    input.amountCharged === undefined
      ? toCents(conversion.facts.charged ?? conversion.facts.orderTotal ?? 0)
      : minorToCents(input.amountCharged, input.currency);
  const creditedBaseCents = toCents(
    conversion.facts.creditedBase ?? conversion.baseAmount,
  );
  const facts: ConversionFacts = {
    ...conversion.facts,
    refunded: refundedCents / 100,
    ...(input.amountCharged === undefined
      ? {}
      : { charged: chargedCents / 100 }),
  };
  const newRefund = input.fullyRefunded
    ? conversion.state !== "excluded"
    : refundedCents > previousCents && conversion.state !== "excluded";

  if (!newRefund) {
    if (refundedCents > previousCents)
      await tx
        .update(conversionTable)
        .set({ facts, updatedAt: now() })
        .where(eq(conversionTable.id, conversion.id));
    return { outcome: "unchanged", events: [] };
  }

  const remainingCents = input.fullyRefunded
    ? 0
    : remainingBaseCents(creditedBaseCents, chargedCents, refundedCents);
  const context = await loadProgramContext(
    tx,
    organizationId,
    conversion.programId,
  );

  // Something is left to earn on: the conversion keeps its state
  if (remainingCents !== null && remainingCents > 0) {
    await tx
      .update(conversionTable)
      .set({
        baseAmount: fromCents(remainingCents),
        facts: { ...facts, creditedBase: creditedBaseCents / 100 },
        updatedAt: now(),
      })
      .where(eq(conversionTable.id, conversion.id));

    const rebased = await rebaseFrozenCommission(
      tx,
      conversion.id,
      remainingCents,
      "refund",
    );

    return {
      outcome: "reduced",
      events: [
        ...rebased,
        ...(await reratePartner(tx, context, conversion.partnerId)),
      ],
    };
  }

  const state = remainingCents === 0 ? "excluded" : "review";
  await tx
    .update(conversionTable)
    .set({
      state,
      reviewReason: "refunded",
      facts,
      decidedBy: null,
      decidedAt: null,
      updatedAt: now(),
    })
    .where(eq(conversionTable.id, conversion.id));

  const reversed = await reverseCommission(
    tx,
    conversion.id,
    "refund",
    state === "excluded"
      ? ["pending", "approved", "paid"]
      : ["pending", "approved"],
  );

  return {
    outcome: state,
    events: [
      ...reversed,
      ...(await reratePartner(tx, context, conversion.partnerId)),
    ],
  };
};

/**
 * Apply a cancellation to a recorded Halo sale (see ./haloOrders
 * recordHaloOrderCancelled for the rules)
 */
export const applyCancel = async (
  tx: LedgerTx,
  organizationId: string,
  conversion: SelectConversion,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> => {
  if (conversion.state === "excluded")
    return { outcome: "unchanged", events: [] };

  await tx
    .update(conversionTable)
    .set({
      state: "excluded",
      reviewReason: "cancelled",
      decidedBy: null,
      decidedAt: null,
      updatedAt: now(),
    })
    .where(eq(conversionTable.id, conversion.id));

  const reversed = await reverseCommission(tx, conversion.id, "refund", [
    "pending",
    "approved",
    "paid",
  ]);
  const context = await loadProgramContext(
    tx,
    organizationId,
    conversion.programId,
  );

  return {
    outcome: "excluded",
    events: [
      ...reversed,
      ...(await reratePartner(tx, context, conversion.partnerId)),
    ],
  };
};
