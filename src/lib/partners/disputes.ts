/**
 * Chargebacks on payments the partner ledger credited (Omni invoices, Halo
 * orders), as the payment processor reports them. The agreements promise a
 * charged-back sale earns nothing: while a dispute is open the sale waits in
 * review (reason `disputed`) and its commission is reversed, so it is
 * neither approved nor paid, and one already paid comes off the partner's
 * next payment once, listed on its statement; a lost dispute excludes the
 * sale like a full refund; one closed in the partner's favor counts it
 * again. Statuses are the processor's dispute statuses as it names them.
 *
 * The processor reports a dispute when it opens, changes and closes, so the
 * same report can arrive twice and reports can arrive out of order: each
 * dispute's latest status is kept with when it was reported, an older report
 * never replaces a newer one, and a closed dispute is never reopened. A
 * report that arrives before its sale is recorded is kept by the same rules
 * and applied when the sale is (./pendingApply)
 */

import { and, desc, eq, ne, sql } from "drizzle-orm";

import { commissionTable, conversionTable } from "lib/db/schema";
import { commissionCents } from "./engine";
import { loadPendingAdjustment, savePendingAdjustment } from "./pendingStore";
import { minorToCents } from "./recurring";
import {
  commissionEvent,
  fromCents,
  loadProgramContext,
  now,
  reopenCommission,
  reratePartner,
  reverseCommission,
  toCents,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type {
  ConversionDispute,
  ConversionFacts,
  SelectConversion,
} from "lib/db/schema";
import type { CommissionEvent, LedgerTx } from "./store";

/** The dispute was decided against the seller: the payment is gone */
const LOST = "lost";

/** Closed statuses; every other status is a dispute still open */
const CLOSED = new Set(["won", "lost", "warning_closed", "prevented"]);

const isClosed = (status: string) => CLOSED.has(status);

/** Whether a sale's chargebacks stop it earning: one lost, or one still open */
export const disputeHold = (facts: ConversionFacts): "lost" | "open" | null => {
  const statuses = Object.values(facts.disputes ?? {}).map((d) => d.status);

  if (statuses.includes(LOST)) return "lost";
  if (statuses.some((status) => !isClosed(status))) return "open";

  return null;
};

/** A chargeback on one channel's order, as the processor reports it */
export interface ChannelDisputeInput {
  channel: "omni" | "halo";
  /** The conversion's external order id (Omni invoice id, Halo order id) */
  externalOrderId: string;
  /** Only this program's conversion, when given (the program on a Halo store) */
  programId?: string;
  disputeId: string;
  /** The processor's dispute status, e.g. needs_response, won or lost */
  status: string;
  /** In minor units */
  amountDisputed: number;
  currency: string;
  /** ISO time the status was reported */
  reportedAt: string;
}

export type DisputeOutcome =
  | "not_credited"
  | "pending"
  | "unchanged"
  | "held"
  | "released"
  | "excluded";

/** A dispute's report, without the order it is for */
export type DisputeReport = Omit<
  ChannelDisputeInput,
  "channel" | "externalOrderId" | "programId"
>;

/**
 * Whether report `next` replaces the one kept for its dispute: it says
 * something new, is not older, and does not reopen a closed dispute
 */
const disputeSupersedes = (
  kept: { status: string; reportedAt: string } | undefined,
  next: { status: string; reportedAt: string },
) =>
  !kept ||
  !(
    kept.status === next.status ||
    Date.parse(kept.reportedAt) > Date.parse(next.reportedAt) ||
    (isClosed(kept.status) && !isClosed(next.status))
  );

/**
 * Give a sale held for a chargeback its commission back once every dispute
 * on it closed in the partner's favor. One reversed before it was paid is
 * reopened (pending, ./store reopenCommission). One reversed after it was
 * paid already came off the partner's balance, so it was or will be taken
 * off a payment once: the sale earns a fresh approved commission at the
 * same rate, which the next payment covers like any other, so nothing is
 * netted twice and nothing is paid twice
 */
const releaseCommission = async (
  tx: LedgerTx,
  conversion: SelectConversion,
): Promise<CommissionEvent[]> => {
  const [live] = await tx
    .select({ id: commissionTable.id })
    .from(commissionTable)
    .where(
      and(
        eq(commissionTable.conversionId, conversion.id),
        ne(commissionTable.status, "reversed"),
      ),
    );
  if (live) return [];

  const [latest] = await tx
    .select()
    .from(commissionTable)
    .where(
      and(
        eq(commissionTable.conversionId, conversion.id),
        eq(commissionTable.status, "reversed"),
      ),
    )
    .orderBy(
      sql`${commissionTable.reversedAt} desc nulls last`,
      desc(commissionTable.createdAt),
    )
    .limit(1);

  if (!latest?.paidAt || latest.reversalReason !== "chargeback")
    return reopenCommission(tx, conversion.id);

  const approvedAt = now();
  const [issued] = await tx
    .insert(commissionTable)
    .values({
      organizationId: latest.organizationId,
      conversionId: conversion.id,
      partnerId: latest.partnerId,
      amount: fromCents(
        commissionCents(toCents(conversion.baseAmount), Number(latest.rate)),
      ),
      rate: latest.rate,
      currency: latest.currency,
      status: "approved",
      holdUntil: latest.holdUntil,
      approvedAt,
      updatedAt: approvedAt,
    })
    .returning();

  return issued ? [commissionEvent("mantle.commission.approved", issued)] : [];
};

/**
 * Apply a chargeback report to a recorded sale (see recordChannelDispute for
 * the rules)
 */
export const applyDispute = async (
  tx: LedgerTx,
  organizationId: string,
  conversion: SelectConversion,
  input: DisputeReport,
): Promise<{ outcome: DisputeOutcome; events: CommissionEvent[] }> => {
  const unchanged = { outcome: "unchanged" as const, events: [] };
  if (!disputeSupersedes(conversion.facts.disputes?.[input.disputeId], input))
    return unchanged;

  const dispute: ConversionDispute = {
    status: input.status,
    amountDisputed: minorToCents(input.amountDisputed, input.currency) / 100,
    reportedAt: input.reportedAt,
  };
  const facts: ConversionFacts = {
    ...conversion.facts,
    disputes: { ...conversion.facts.disputes, [input.disputeId]: dispute },
  };
  const hold = disputeHold(facts);
  const heldForDispute =
    conversion.state === "review" && conversion.reviewReason === "disputed";

  const target =
    conversion.state === "excluded"
      ? null
      : hold === "lost"
        ? ({ state: "excluded", reviewReason: "disputed" } as const)
        : hold === "open" && conversion.state === "counted"
          ? ({ state: "review", reviewReason: "disputed" } as const)
          : hold === null && heldForDispute
            ? ({ state: "counted", reviewReason: null } as const)
            : null;

  await tx
    .update(conversionTable)
    .set({
      facts,
      ...(target ? { ...target, decidedBy: null, decidedAt: null } : {}),
      updatedAt: now(),
    })
    .where(eq(conversionTable.id, conversion.id));

  if (!target)
    return {
      outcome:
        hold === "open" && conversion.state === "review" ? "held" : "unchanged",
      events: [],
    };

  // A paid one too: reversed once, when the hold starts, whatever follows
  const changed =
    target.state === "counted"
      ? await releaseCommission(tx, conversion)
      : await reverseCommission(tx, conversion.id, "chargeback", [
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
    outcome:
      target.state === "counted"
        ? "released"
        : target.state === "excluded"
          ? "excluded"
          : "held",
    events: [
      ...changed,
      ...(await reratePartner(tx, context, conversion.partnerId)),
    ],
  };
};

/**
 * Apply a chargeback report to the conversion of the order it disputes. An
 * open one moves a counted conversion to review (reason `disputed`) and
 * reverses its commission, a paid one too: a paid commission under an open
 * dispute is a clawback from the start, netted against the partner's next
 * payout and listed on that payment's statement, so the payout and the
 * statement agree on it. A lost dispute excludes the conversion (reason
 * `disputed`) and reverses its commission if it still has one, so a
 * commission is never taken back twice. Once every dispute on it closed in
 * the partner's favor, a conversion held only for a dispute is counted
 * again: a commission reversed before it was paid is reopened, and one
 * reversed after it was paid is issued again, approved at the same rate,
 * for the next payout to cover. A conversion already in review for another
 * reason keeps that reason, and an excluded one stays excluded. Either
 * change clears a human's earlier decision. A report older than the one kept
 * for the dispute, or one reopening a closed dispute, changes nothing.
 *
 * A report on an order not recorded as a sale yet (its paid or confirmed
 * event still on its way) is kept for it by the same rules (outcome
 * `pending`, ./pendingStore) and applied when the sale is recorded, so the
 * sale ends as if the report had arrived after it
 */
export const recordChannelDispute = (
  db: ChannelDb,
  organizationId: string,
  { channel, externalOrderId, programId, ...report }: ChannelDisputeInput,
): Promise<{ outcome: DisputeOutcome; events: CommissionEvent[] }> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const [conversion] = await tx
      .select()
      .from(conversionTable)
      .where(
        and(
          eq(conversionTable.organizationId, organizationId),
          eq(conversionTable.channel, channel),
          eq(conversionTable.externalOrderId, externalOrderId),
        ),
      );

    if (conversion) {
      // The program on a Halo store only sees its own orders
      if (programId && conversion.programId !== programId)
        return { outcome: "not_credited", events: [] };

      return applyDispute(tx, organizationId, conversion, report);
    }

    const key = { organizationId, channel, externalOrderId };
    const kept = await loadPendingAdjustment(tx, key);
    const { disputeId, ...dispute } = report;
    if (disputeSupersedes(kept.disputes[disputeId], dispute))
      await savePendingAdjustment(tx, key, {
        ...kept,
        disputes: { ...kept.disputes, [disputeId]: dispute },
      });

    return { outcome: "pending", events: [] };
  });
