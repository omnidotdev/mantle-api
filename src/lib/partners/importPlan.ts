/**
 * Plan an Etsy Orders import: attribute coded orders to partners, decide which
 * need a human's review, and work out what changes against the conversions a
 * workspace already has. Pure; the caller applies the plan in one transaction
 * and re-rates pending commissions with the engine
 */

import type { EtsyOrder } from "./etsyCsv";

type ConversionState = "counted" | "review" | "excluded";

export type ReviewReason =
  | "adjusted"
  | "cancelled"
  | "refunded"
  | "self_referral"
  | "currency"
  | "partner_paused"
  | "disputed"
  | "coverage_unknown";

type CommissionStatus = "pending" | "approved" | "paid" | "reversed";

type ReversalReason =
  | "refund"
  | "adjusted"
  | "fraud"
  | "self_referral"
  | "chargeback"
  | "other";

/** A referral code of the program's partners */
interface ImportCode {
  /** Uppercased */
  code: string;
  referralCodeId: string;
  partnerId: string;
  /** A switched-off code no longer earns: orders using it are late uses */
  active: boolean;
}

interface ImportPartner {
  id: string;
  /** YYYY-MM-DD, first day sales count */
  startedOn: string;
  /** YYYY-MM-DD, last day sales count */
  endedOn: string | null;
  /** YYYY-MM-DD, first day of a pause; sales from then on wait for review */
  pausedOn: string | null;
  /** The partner's own Etsy buyer ids, for self-referral */
  ownBuyerIds: string[];
}

/** A conversion the workspace already has on the Etsy channel */
export interface ExistingConversion {
  id: string;
  /** The program that owns it; an import into another program never touches it */
  programId: string;
  partnerId: string;
  state: ConversionState;
  /** Base from Etsy's facts as last imported, never a human's corrected base */
  importedBaseCents: number;
  /** Etsy's adjusted order total as last imported, in cents, null when none */
  importedAdjustedCents: number | null;
  /** The reason the last import found (kept after a human decides), null when none */
  reviewReason: ReviewReason | null;
  /** Set when a human counted or excluded it */
  decidedAt: string | null;
  /** Its live (not reversed) commission's status, null when it has none */
  commissionStatus: Exclude<CommissionStatus, "reversed"> | null;
  /**
   * A commission of it was paid and then taken back (held for review, or
   * reversed), so its amounts are as settled as a paid one's
   */
  paidTakenBack?: boolean;
}

/** A synced `channel_order` for the same receipt */
interface SyncedOrder {
  status: string;
  /** Etsy's raw status, such as "Partially Refunded" */
  etsyStatus: string | null;
}

interface ImportInput {
  /** The program imported into */
  programId: string;
  orders: EtsyOrder[];
  codes: ImportCode[];
  /** Codes of partners in the workspace's other programs (uppercased), skipped */
  otherProgramCodes?: ReadonlySet<string>;
  partners: ImportPartner[];
  /** Keyed by external order id (Etsy receipt id) */
  existing: ReadonlyMap<string, ExistingConversion>;
  /** Keyed by Etsy receipt id */
  syncedOrders: ReadonlyMap<string, SyncedOrder>;
  program: { currency: string };
}

interface ConversionInsert {
  externalOrderId: string;
  partnerId: string;
  referralCodeId: string;
  code: string;
  occurredOn: string;
  baseCents: number;
  currency: string;
  /** Excluded only when Etsy shows it fully refunded or cancelled */
  state: ConversionState;
  reviewReason: ReviewReason | null;
  facts: EtsyOrder["facts"];
}

/** What happens to an updated conversion's commission */
type CommissionAction =
  /** Leave it; a pending one is re-rated with the rest */
  | { action: "keep" }
  /**
   * Reverse a pending or approved commission; a paid one too when
   * `includePaid` (a full refund, or a sale held for review), which the
   * partner's next payout nets
   */
  | { action: "reverse"; reason: ReversalReason; includePaid?: true }
  /**
   * Bring an approved or paid commission to the reduced item total after a
   * partial refund: just the difference is reversed, a paid one netted
   * from the partner's next payout
   */
  | { action: "rebase"; reason: ReversalReason }
  /** Reopen a reversed, never paid commission as pending (or create one) */
  | { action: "reopen" };

interface ConversionUpdate {
  conversionId: string;
  externalOrderId: string;
  partnerId: string;
  state: ConversionState;
  reviewReason: ReviewReason | null;
  /** Etsy's base (after a partial refund, the reduced item total), replacing any human correction */
  baseCents: number;
  facts: EtsyOrder["facts"];
  /**
   * A human's earlier decision no longer stands. False on a human's
   * exclusion, which only has its facts refreshed
   */
  clearsDecision: boolean;
  commission: CommissionAction;
}

export interface ImportPlan {
  inserts: ConversionInsert[];
  updates: ConversionUpdate[];
  /** External order ids already imported with the same facts */
  unchanged: string[];
  /** External order ids from before their partner's start date */
  beforeStart: string[];
  /**
   * Orders that used a code after it stopped earning (switched off, or after
   * its partner's end date): not credited, listed so the Etsy coupon
   * gets turned off
   */
  lateUses: {
    referralCodeId: string;
    code: string;
    partnerId: string;
    externalOrderId: string;
    saleDate: string;
  }[];
  /** External order ids already attributed in another program, left alone */
  otherProgram: string[];
  /** External order ids Etsy shows fully refunded or cancelled, not counted */
  refunded: string[];
  /** External order ids partly refunded, counted on the reduced item total */
  reduced: string[];
  /**
   * Codes that are no active referral code in the workspace (shop-wide
   * promos), never stored
   */
  unmatchedCodes: { code: string; orders: number }[];
  /** Conversions this import puts into review */
  review: {
    externalOrderId: string;
    partnerId: string;
    reason: ReviewReason;
  }[];
  /**
   * New conversions per partner (counted, held for review, or refunded); the
   * base counts only counted ones
   */
  perPartner: { partnerId: string; newCount: number; newBaseCents: number }[];
  /** Attributed orders whose receipt matched a synced channel order */
  verifiedAgainstSync: number;
}

const REVERSAL_REASON: Record<ReviewReason, ReversalReason> = {
  adjusted: "adjusted",
  cancelled: "refund",
  refunded: "refund",
  self_referral: "self_referral",
  currency: "other",
  partner_paused: "other",
  disputed: "chargeback",
  coverage_unknown: "other",
};

/** Half a cent, the tolerance between Etsy's dollar amounts */
const HALF_CENT = 0.005;

/** What Etsy's facts say about one order, before any human decision */
interface Outcome {
  state: ConversionState;
  reviewReason: ReviewReason | null;
  /** The base it counts on: the reduced item total after a partial refund */
  baseCents: number;
  /** Partly refunded, counted on the reduced item total */
  reduced: boolean;
  /**
   * The reason comes from the export's amounts alone, which a human who
   * already decided has seen
   */
  fromAmounts: boolean;
}

/**
 * The item total after a partial refund, or null when the export cannot tell
 * it apart from shipping and tax. Etsy's adjusted total covers the whole
 * order, so it is the item total only when the order had no shipping or tax,
 * which needs both columns present and zero (a missing column is unknown)
 */
const reducedBaseCents = (order: EtsyOrder): number | null => {
  const { adjustedTotal, orderTotal, shipping, shippingDiscount, salesTax } =
    order.facts;

  if (adjustedTotal === null || shipping === null || salesTax === null)
    return null;
  if (Math.abs(shipping - (shippingDiscount ?? 0)) > HALF_CENT) return null;
  if (Math.abs(salesTax) > HALF_CENT) return null;
  // The order total must be the item total, or some other charge is in it
  if (Math.abs(orderTotal * 100 - order.baseCents) > 1) return null;
  if (adjustedTotal <= HALF_CENT || adjustedTotal >= orderTotal) return null;

  return Math.round(adjustedTotal * 100);
};

/**
 * Decide an order from Etsy's facts. A full refund or cancellation is not
 * counted, without a human. A partial refund counts on the reduced item total
 * when the export gives it (see reducedBaseCents), else waits for review, as
 * do a partner's own purchase, another currency, and a sale while the partner
 * is paused
 */
const assess = (
  order: EtsyOrder,
  partner: ImportPartner | undefined,
  synced: SyncedOrder | undefined,
  currency: string,
): Outcome => {
  const etsyStatus = synced?.etsyStatus?.toLowerCase() ?? null;
  const { adjustedTotal, orderTotal } = order.facts;
  const refundedToZero =
    adjustedTotal !== null &&
    Math.abs(adjustedTotal) <= HALF_CENT &&
    orderTotal > HALF_CENT;
  const notCounted = (
    reviewReason: ReviewReason,
    fromAmounts = false,
  ): Outcome => ({
    state: "excluded",
    reviewReason,
    baseCents: order.baseCents,
    reduced: false,
    fromAmounts,
  });

  if (etsyStatus === "fully refunded") return notCounted("refunded");
  if (synced?.status === "cancelled") return notCounted("cancelled");
  if (refundedToZero) return notCounted("refunded", true);

  const partlyRefunded = etsyStatus === "partially refunded";
  const reduced = order.adjusted ? reducedBaseCents(order) : null;
  let reviewReason: ReviewReason | null = null;
  let fromAmounts = false;

  if (order.adjusted && reduced === null) {
    reviewReason = partlyRefunded ? "refunded" : "adjusted";
    fromAmounts = !partlyRefunded;
  } else if (partlyRefunded && !order.adjusted) reviewReason = "refunded";
  else if (
    order.buyerUserId &&
    partner?.ownBuyerIds.includes(order.buyerUserId)
  )
    reviewReason = "self_referral";
  else if (order.currency !== currency.toUpperCase()) reviewReason = "currency";
  else if (partner?.pausedOn && order.saleDate >= partner.pausedOn)
    reviewReason = "partner_paused";

  return {
    state: reviewReason ? "review" : "counted",
    reviewReason,
    baseCents: reduced ?? order.baseCents,
    reduced: reduced !== null,
    fromAmounts,
  };
};

const adjustedCents = (order: EtsyOrder) =>
  order.facts.adjustedTotal === null
    ? null
    : Math.round(order.facts.adjustedTotal * 100);

/**
 * Decide what an import changes on an existing conversion, or null when
 * nothing does. A human's exclusion (fraud, a paused partner under
 * investigation) always stands, as it does on Omni and Halo refunds: a
 * changed export only refreshes its facts, and its reversed commission stays
 * reversed. Any other human decision stands until Etsy reports something new
 * (a changed amount, or a new reason to doubt it from the synced order or the
 * partner). Facts that settle an order on
 * their own (a full refund, or a partial one with the reduced item total) are
 * applied without a human, a paid commission included: a full refund
 * reverses it, a partial one reverses just the difference, and either nets
 * against the partner's next payout. Otherwise an approved or paid commission
 * never changes amount, so a change sends it to review, and a paid one in
 * review is left for the human
 */
const planUpdate = (
  order: EtsyOrder,
  existing: ExistingConversion,
  outcome: Outcome,
): ConversionUpdate | null => {
  const amountsChanged =
    order.baseCents !== existing.importedBaseCents ||
    adjustedCents(order) !== existing.importedAdjustedCents;
  const decided = existing.decidedAt !== null;

  if (decided && existing.state === "excluded")
    return amountsChanged
      ? {
          conversionId: existing.id,
          externalOrderId: order.externalOrderId,
          partnerId: existing.partnerId,
          state: "excluded",
          reviewReason: existing.reviewReason,
          baseCents: outcome.baseCents,
          facts: order.facts,
          clearsDecision: false,
          commission: { action: "keep" },
        }
      : null;

  const newDoubt =
    outcome.reviewReason !== null &&
    outcome.reviewReason !== existing.reviewReason;
  const changed = decided
    ? amountsChanged || (newDoubt && !outcome.fromAmounts)
    : amountsChanged ||
      outcome.reviewReason !== existing.reviewReason ||
      outcome.state !== existing.state;

  if (!changed) return null;

  const status = existing.commissionStatus;
  // One paid and taken back while held is settled too: only a human counts it again
  const frozen =
    status === "approved" ||
    status === "paid" ||
    (status === null && existing.paidTakenBack === true);

  let target: Pick<Outcome, "state" | "reviewReason" | "baseCents"> = outcome;
  if (outcome.state === "counted" && !outcome.reduced && (decided || frozen))
    target = {
      state: "review",
      reviewReason: "adjusted",
      baseCents: outcome.baseCents,
    };

  let commission: CommissionAction = { action: "keep" };

  if (target.state === "excluded" && status)
    commission = { action: "reverse", reason: "refund", includePaid: true };
  else if (target.state === "review" && target.reviewReason) {
    // A paid one too: taken off the next payment once, and listed on its
    // statement; counted again later, it is paid again
    if (status)
      commission = {
        action: "reverse",
        reason: REVERSAL_REASON[target.reviewReason],
        includePaid: true,
      };
  } else if (target.state === "counted") {
    if (frozen && amountsChanged)
      commission = { action: "rebase", reason: "refund" };
    else if (existing.state !== "counted") commission = { action: "reopen" };
  }

  return {
    conversionId: existing.id,
    externalOrderId: order.externalOrderId,
    partnerId: existing.partnerId,
    state: target.state,
    reviewReason: target.reviewReason,
    baseCents: target.baseCents,
    facts: order.facts,
    clearsDecision: decided,
    commission,
  };
};

export const planEtsyImport = (input: ImportInput): ImportPlan => {
  const codes = new Map(input.codes.map((c) => [c.code.toUpperCase(), c]));
  const partners = new Map(input.partners.map((p) => [p.id, p]));
  // The same order can arrive twice (overlapping exports); the last one wins
  const orders = [
    ...new Map(input.orders.map((o) => [o.externalOrderId, o])).values(),
  ];

  const plan: ImportPlan = {
    inserts: [],
    updates: [],
    unchanged: [],
    beforeStart: [],
    lateUses: [],
    otherProgram: [],
    refunded: [],
    reduced: [],
    unmatchedCodes: [],
    review: [],
    perPartner: [],
    verifiedAgainstSync: 0,
  };
  const unmatched = new Map<string, number>();
  const perPartner = new Map<string, ImportPlan["perPartner"][number]>();

  const outcomeOf = (order: EtsyOrder, partner: ImportPartner | undefined) => {
    const synced = input.syncedOrders.get(order.externalOrderId);

    if (synced) plan.verifiedAgainstSync++;

    return assess(order, partner, synced, input.program.currency);
  };

  const track = (
    externalOrderId: string,
    partnerId: string,
    target: { state: ConversionState; reviewReason: ReviewReason | null },
    reduced: boolean,
  ) => {
    if (target.state === "excluded") plan.refunded.push(externalOrderId);
    else if (target.state === "counted" && reduced)
      plan.reduced.push(externalOrderId);
    else if (target.state === "review" && target.reviewReason)
      plan.review.push({
        externalOrderId,
        partnerId,
        reason: target.reviewReason,
      });
  };

  for (const order of orders) {
    const existing = input.existing.get(order.externalOrderId);

    // Another program's conversion is never changed from this one
    if (existing && existing.programId !== input.programId) {
      plan.otherProgram.push(order.externalOrderId);
      continue;
    }

    // An existing conversion stays with its partner even if its code was retired
    if (existing) {
      const outcome = outcomeOf(order, partners.get(existing.partnerId));
      const update = planUpdate(order, existing, outcome);

      if (!update) {
        plan.unchanged.push(order.externalOrderId);
        continue;
      }

      plan.updates.push(update);
      // A human's exclusion kept with fresh facts is neither newly refunded nor held
      if (existing.decidedAt !== null && !update.clearsDecision) continue;
      track(
        order.externalOrderId,
        existing.partnerId,
        update,
        outcome.reduced && update.state === "counted",
      );
      continue;
    }

    const match = codes.get(order.code);

    if (!match) {
      // Another program's partner code is not a shop-wide promo
      if (!input.otherProgramCodes?.has(order.code))
        unmatched.set(order.code, (unmatched.get(order.code) ?? 0) + 1);
      continue;
    }

    const partner = partners.get(match.partnerId);

    if (!partner || order.saleDate < partner.startedOn) {
      plan.beforeStart.push(order.externalOrderId);
      continue;
    }

    if (
      !match.active ||
      (partner.endedOn !== null && order.saleDate > partner.endedOn)
    ) {
      plan.lateUses.push({
        referralCodeId: match.referralCodeId,
        code: match.code,
        partnerId: match.partnerId,
        externalOrderId: order.externalOrderId,
        saleDate: order.saleDate,
      });
      continue;
    }

    const outcome = outcomeOf(order, partner);

    plan.inserts.push({
      externalOrderId: order.externalOrderId,
      partnerId: match.partnerId,
      referralCodeId: match.referralCodeId,
      code: order.code,
      occurredOn: order.saleDate,
      baseCents: outcome.baseCents,
      currency: order.currency,
      state: outcome.state,
      reviewReason: outcome.reviewReason,
      facts: order.facts,
    });

    const totals = perPartner.get(match.partnerId) ?? {
      partnerId: match.partnerId,
      newCount: 0,
      newBaseCents: 0,
    };

    totals.newCount++;
    if (outcome.state === "counted") totals.newBaseCents += outcome.baseCents;
    perPartner.set(match.partnerId, totals);

    track(order.externalOrderId, match.partnerId, outcome, outcome.reduced);
  }

  plan.unmatchedCodes = [...unmatched]
    .map(([code, count]) => ({ code, orders: count }))
    .sort((a, b) => b.orders - a.orders || a.code.localeCompare(b.code));
  plan.perPartner = [...perPartner.values()];

  return plan;
};
