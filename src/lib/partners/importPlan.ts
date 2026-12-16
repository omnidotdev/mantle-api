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
  | "currency";

type CommissionStatus = "pending" | "approved" | "paid" | "reversed";

type ReversalReason =
  | "refund"
  | "adjusted"
  | "fraud"
  | "self_referral"
  | "other";

/** An active referral code in the workspace */
interface ImportCode {
  /** Uppercased */
  code: string;
  referralCodeId: string;
  partnerId: string;
}

interface ImportPartner {
  id: string;
  /** YYYY-MM-DD, first day sales count */
  startedOn: string;
  /** YYYY-MM-DD, first day sales no longer count */
  endedOn: string | null;
  /** The partner's own Etsy buyer ids, for self-referral */
  ownBuyerIds: string[];
}

/** A conversion the workspace already has on the Etsy channel */
export interface ExistingConversion {
  id: string;
  partnerId: string;
  state: ConversionState;
  /** Base from Etsy's facts as last imported, never a human's corrected base */
  importedBaseCents: number;
  /** The reason the last import found (kept after a human decides), null when none */
  reviewReason: ReviewReason | null;
  /** Set when a human counted or excluded it */
  decidedAt: string | null;
  commissionStatus: CommissionStatus | null;
}

/** A synced `channel_order` for the same receipt */
interface SyncedOrder {
  status: string;
  /** Etsy's raw status, such as "Partially Refunded" */
  etsyStatus: string | null;
}

interface ImportInput {
  orders: EtsyOrder[];
  codes: ImportCode[];
  /** Active codes of partners in the workspace's other programs (uppercased), skipped */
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
  state: "counted" | "review";
  reviewReason: ReviewReason | null;
  facts: EtsyOrder["facts"];
}

/** What happens to an updated conversion's commission */
type CommissionAction =
  /** Leave it; a pending one is re-rated with the rest */
  | { action: "keep" }
  /** Reverse a pending or approved commission */
  | { action: "reverse"; reason: ReversalReason }
  /** Reopen a reversed, never paid commission as pending (or create one) */
  | { action: "reopen" };

interface ConversionUpdate {
  conversionId: string;
  externalOrderId: string;
  partnerId: string;
  state: "counted" | "review";
  reviewReason: ReviewReason | null;
  /** Etsy's base, replacing any human correction */
  baseCents: number;
  facts: EtsyOrder["facts"];
  /** A human's earlier decision no longer stands */
  clearsDecision: boolean;
  commission: CommissionAction;
}

export interface ImportPlan {
  inserts: ConversionInsert[];
  updates: ConversionUpdate[];
  /** External order ids already imported with the same facts */
  unchanged: string[];
  /** External order ids outside their partner's dates */
  beforeStart: string[];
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
  /** New conversions per partner; the base counts only counted ones */
  perPartner: { partnerId: string; newCount: number; newBaseCents: number }[];
  /** Attributed orders whose receipt matched a synced channel order */
  verifiedAgainstSync: number;
}

const REFUNDED = new Set(["partially refunded", "fully refunded"]);

const REVERSAL_REASON: Record<ReviewReason, ReversalReason> = {
  adjusted: "adjusted",
  cancelled: "refund",
  refunded: "refund",
  self_referral: "self_referral",
  currency: "other",
};

const reviewReasonFor = (
  order: EtsyOrder,
  partner: ImportPartner | undefined,
  synced: SyncedOrder | undefined,
  currency: string,
): ReviewReason | null => {
  if (synced?.etsyStatus && REFUNDED.has(synced.etsyStatus.toLowerCase()))
    return "refunded";
  if (synced?.status === "cancelled") return "cancelled";
  if (order.adjusted) return "adjusted";
  if (order.buyerUserId && partner?.ownBuyerIds.includes(order.buyerUserId))
    return "self_referral";
  if (order.currency !== currency.toUpperCase()) return "currency";

  return null;
};

const inWindow = (occurredOn: string, partner: ImportPartner) =>
  occurredOn >= partner.startedOn &&
  (!partner.endedOn || occurredOn < partner.endedOn);

/**
 * Decide what an import changes on an existing conversion, or null when
 * nothing does. A human's decision stands until Etsy's facts change; an
 * approved or paid commission never changes amount, so a changed base sends
 * it to review, and a paid one is left for the human
 */
const planUpdate = (
  order: EtsyOrder,
  existing: ExistingConversion,
  reason: ReviewReason | null,
): ConversionUpdate | null => {
  const factsChanged =
    order.baseCents !== existing.importedBaseCents ||
    reason !== existing.reviewReason;

  if (!factsChanged) return null;

  const decided = existing.decidedAt !== null || existing.state === "excluded";
  const frozen =
    existing.commissionStatus === "approved" ||
    existing.commissionStatus === "paid";
  const toReview = reason !== null || decided || frozen;
  const reviewReason = toReview ? (reason ?? "adjusted") : null;

  let commission: CommissionAction = { action: "keep" };

  if (reviewReason) {
    if (
      existing.commissionStatus === "pending" ||
      existing.commissionStatus === "approved"
    )
      commission = { action: "reverse", reason: REVERSAL_REASON[reviewReason] };
  } else if (existing.state === "review") commission = { action: "reopen" };

  return {
    conversionId: existing.id,
    externalOrderId: order.externalOrderId,
    partnerId: existing.partnerId,
    state: reviewReason ? "review" : "counted",
    reviewReason,
    baseCents: order.baseCents,
    facts: order.facts,
    clearsDecision: existing.decidedAt !== null,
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
    unmatchedCodes: [],
    review: [],
    perPartner: [],
    verifiedAgainstSync: 0,
  };
  const unmatched = new Map<string, number>();
  const perPartner = new Map<string, ImportPlan["perPartner"][number]>();

  const assess = (order: EtsyOrder, partner: ImportPartner | undefined) => {
    const synced = input.syncedOrders.get(order.externalOrderId);

    if (synced) plan.verifiedAgainstSync++;

    return reviewReasonFor(order, partner, synced, input.program.currency);
  };

  for (const order of orders) {
    const existing = input.existing.get(order.externalOrderId);

    // An existing conversion stays with its partner even if its code was retired
    if (existing) {
      const reason = assess(order, partners.get(existing.partnerId));
      const update = planUpdate(order, existing, reason);

      if (!update) {
        plan.unchanged.push(order.externalOrderId);
        continue;
      }

      plan.updates.push(update);
      if (update.reviewReason)
        plan.review.push({
          externalOrderId: order.externalOrderId,
          partnerId: existing.partnerId,
          reason: update.reviewReason,
        });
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

    if (!partner || !inWindow(order.saleDate, partner)) {
      plan.beforeStart.push(order.externalOrderId);
      continue;
    }

    const reason = assess(order, partner);

    plan.inserts.push({
      externalOrderId: order.externalOrderId,
      partnerId: match.partnerId,
      referralCodeId: match.referralCodeId,
      code: order.code,
      occurredOn: order.saleDate,
      baseCents: order.baseCents,
      currency: order.currency,
      state: reason ? "review" : "counted",
      reviewReason: reason,
      facts: order.facts,
    });

    const totals = perPartner.get(match.partnerId) ?? {
      partnerId: match.partnerId,
      newCount: 0,
      newBaseCents: 0,
    };

    totals.newCount++;
    if (!reason) totals.newBaseCents += order.baseCents;
    perPartner.set(match.partnerId, totals);

    if (reason)
      plan.review.push({
        externalOrderId: order.externalOrderId,
        partnerId: match.partnerId,
        reason,
      });
  }

  plan.unmatchedCodes = [...unmatched]
    .map(([code, count]) => ({ code, orders: count }))
    .sort((a, b) => b.orders - a.orders || a.code.localeCompare(b.code));
  plan.perPartner = [...perPartner.values()];

  return plan;
};
