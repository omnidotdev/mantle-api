/**
 * Subscription referrals for Omni's own partner program: a customer who signs
 * up through a partner's `?ref=<code>` link is recorded as their referral,
 * and each of the customer's paid invoices inside the program's recurring
 * window becomes a conversion the partner ledger (./store) commissions at the
 * partner's rate, held for the program's hold days. Refunds undo it: a full
 * refund excludes the conversion and reverses its commission (a paid one
 * too, netted from the next payout), and a partial one earns on what is
 * left, any difference already paid netted the same way, when the invoice
 * was for its commissionable lines alone (otherwise it waits for review).
 * Amounts arrive in
 * the currency's minor units.
 *
 * A customer's invoice paid before their referral arrives is kept for a
 * short while (./unreferredStore) and credited when the referral is
 * recorded, as if the events had arrived in order.
 *
 * A referred customer who deletes their account is forgotten
 * (forgetReferredUser): a referral that cannot have earned anything is
 * deleted, and one that did keeps its commission records without the
 * account's id or email hash.
 *
 * Fed by POST /webhooks/omni-partners (./omniPartnersWebhook). Every write is
 * idempotent: one referral per user, one conversion per invoice
 */

import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

import {
  conversionTable,
  eventReceiptTable,
  partnerProgramTable,
  partnerTable,
  personTable,
  referralCodeTable,
  referralTable,
} from "lib/db/schema";
import { localDay } from "lib/time/localDay";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import { applyPendingAdjustment } from "./pendingApply";
import { loadPendingAdjustment, savePendingAdjustment } from "./pendingStore";
import {
  hashCanonicalEmail,
  hashEmail,
  minorToCents,
  paidWithinWindow,
} from "./recurring";
import { applyRefund, refundSupersedes } from "./refunds";
import {
  fromCents,
  loadProgramContext,
  now,
  reratePartner,
  withPartnersLock,
} from "./store";
import {
  discardUnreferredInvoices,
  saveUnreferredInvoice,
  takeUnreferredInvoices,
  userIdSha256,
} from "./unreferredStore";

import type { ChannelDb } from "lib/channels/store";
import type { REFERRAL_UNCREDITED_REASONS } from "lib/db/schema";
import type { RefundOutcome } from "./refunds";
import type { CommissionEvent, LedgerTx } from "./store";

type UncreditedReason = (typeof REFERRAL_UNCREDITED_REASONS)[number];

/** Conversions of subscription invoices live on their own channel */
const CHANNEL = "omni";

export interface ReferralInput {
  userId: string;
  /**
   * The codes the user's recent links carried, lowercased, newest first and
   * never empty. Outside sites tag their own links with `?ref=` too, so the
   * newest is not always a partner's
   */
  codes: readonly string[];
  /** Hex SHA-256 of the user's lowercased, trimmed email, null when unknown */
  emailSha256: string | null;
  /**
   * Hex SHA-256 of the user's canonical email (plus tag dropped, and for
   * Gmail the dots), null when unknown (sent by newer identity providers)
   */
  emailCanonicalSha256?: string | null;
  /** ISO time */
  referredAt: string;
}

/**
 * The receipt kept once a user's account is deleted, so a sign-up reported
 * after the deletion is not recorded again. Holds a hash of the account id,
 * never the id
 */
const deletedUserKey = (userId: string) =>
  `gatekeeper.user.deleted:${userIdSha256(userId)}`;

/** Whether the account `userId` was deleted (see deletedUserKey) */
const isDeletedUser = async (
  tx: LedgerTx,
  organizationId: string,
  userId: string,
): Promise<boolean> => {
  const [receipt] = await tx
    .select({ key: eventReceiptTable.eventKey })
    .from(eventReceiptTable)
    .where(
      and(
        eq(eventReceiptTable.organizationId, organizationId),
        eq(eventReceiptTable.eventKey, deletedUserKey(userId)),
      ),
    );
  return Boolean(receipt);
};

type ReferralOutcome =
  | UncreditedReason
  | "credited"
  | "unknown_code"
  | "duplicate"
  | "deleted_user";

/**
 * Record a sign-up through a partner's link. Of the user's recent codes,
 * newest first, the newest one a partner in the workspace holds is the
 * referral's, as the latest partner link counts: when it is switched off the
 * referral is recorded uncredited, never moved to an older partner's code. A
 * code no partner holds (a tag another site adds) is skipped, and when no code is known
 * nothing is kept, as for a sign-up of an account already deleted. The code
 * is recorded with its partner, earning nothing (with the reason) when the
 * user's email is one of the partner's own (the plain or the canonical hash,
 * so a plus-address or Gmail dots count as the partner's), the code is
 * switched off, or they were not an approved partner on the day (not
 * approved yet, removed, or outside their dates). A sign-up while the partner
 * is paused is credited to them: a pause only holds commissions while it is
 * looked into, so the invoices it brings wait for review while the partner
 * stays paused (recordInvoicePaid). The first referral of a user stands.
 *
 * Invoices of the user paid before the referral arrived (./unreferredStore)
 * are credited, oldest first, through the same path as an invoice paid
 * after it, when the referral is recorded credited; otherwise they are
 * discarded. Returns the commission changes to announce
 */
export const recordReferral = (
  db: ChannelDb,
  organizationId: string,
  input: ReferralInput,
): Promise<{
  outcome: ReferralOutcome;
  /** How many invoices paid before the referral were run through crediting */
  replayed: number;
  events: CommissionEvent[];
}> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const outcome = await insertReferral(tx, organizationId, input);

    if (outcome !== "credited") {
      await discardUnreferredInvoices(tx, organizationId, input.userId);
      return { outcome, replayed: 0, events: [] };
    }

    const events: CommissionEvent[] = [];
    const invoices = await takeUnreferredInvoices(
      tx,
      organizationId,
      input.userId,
    );
    for (const invoice of invoices)
      events.push(
        ...(
          await creditInvoicePaid(tx, organizationId, {
            ...invoice,
            ownerUserId: input.userId,
          })
        ).events,
      );

    return { outcome, replayed: invoices.length, events };
  });

/**
 * Whether the referred user's email is one of the partner's own: the plain
 * hashes match, or the canonical ones do (a plus-address or Gmail dots of a
 * partner's address), or the user's plain address is a partner address's
 * canonical form. An event without the canonical hash (an older identity
 * provider) misses a plus-address or Gmail dots on the user's side
 */
const isOwnEmail = (
  partnerEmails: readonly string[],
  {
    emailSha256,
    emailCanonicalSha256,
  }: Pick<ReferralInput, "emailSha256" | "emailCanonicalSha256">,
): boolean =>
  partnerEmails.some((email) => {
    const plain = hashEmail(email);
    const canonical = hashCanonicalEmail(email);

    return (
      (emailSha256 != null &&
        (emailSha256 === plain || emailSha256 === canonical)) ||
      (emailCanonicalSha256 != null && emailCanonicalSha256 === canonical)
    );
  });

/** Record the referral itself (see recordReferral), inside the ledger lock */
const insertReferral = async (
  tx: LedgerTx,
  organizationId: string,
  input: ReferralInput,
): Promise<ReferralOutcome> => {
  if (await isDeletedUser(tx, organizationId, input.userId))
    return "deleted_user";

  const codes = [...new Set(input.codes.map((code) => code.toUpperCase()))];
  if (!codes.length) return "unknown_code";

  const known = await tx
    .select({
      referralCodeId: referralCodeTable.id,
      code: referralCodeTable.code,
      active: referralCodeTable.active,
      partnerId: partnerTable.id,
      status: partnerTable.status,
      startedOn: partnerTable.startedOn,
      endedOn: partnerTable.endedOn,
      emails: personTable.emails,
    })
    .from(referralCodeTable)
    .innerJoin(partnerTable, eq(partnerTable.id, referralCodeTable.partnerId))
    .leftJoin(personTable, eq(personTable.id, partnerTable.personId))
    .where(
      and(
        eq(referralCodeTable.organizationId, organizationId),
        inArray(referralCodeTable.code, codes),
      ),
    );

  // The latest partner link counts: the newest code Mantle knows, even when switched off
  const match = codes
    .flatMap((code) => known.filter((candidate) => candidate.code === code))
    .at(0);
  if (!match) return "unknown_code";

  const day = await workspaceDay(
    tx,
    organizationId,
    new Date(input.referredAt),
  );
  const ownEmail = isOwnEmail(match.emails ?? [], input);

  let reason: UncreditedReason | null = null;
  if (ownEmail) reason = "self_referral";
  else if (!match.active) reason = "code_inactive";
  else if (
    (match.status !== "approved" && match.status !== "paused") ||
    day < match.startedOn ||
    (match.endedOn !== null && day > match.endedOn)
  )
    reason = "partner_inactive";

  const inserted = await tx
    .insert(referralTable)
    .values({
      organizationId,
      userId: input.userId,
      partnerId: match.partnerId,
      referralCodeId: match.referralCodeId,
      code: match.code.toLowerCase(),
      emailSha256: input.emailSha256,
      referredAt: input.referredAt,
      uncreditedReason: reason,
    })
    .onConflictDoNothing({
      target: [referralTable.organizationId, referralTable.userId],
    })
    .returning({ id: referralTable.id });

  if (!inserted.length) return "duplicate";

  return reason ?? "credited";
};

/**
 * Forget a referred customer whose account was deleted. Their referral is
 * deleted when it cannot have earned anything: no invoice paid yet, its
 * partner gone, or uncredited (a sign-up during a pause still earns, so it
 * stays). Otherwise its conversions and commissions are the partner's
 * records the law keeps, so the referral stays with them but without the
 * account's id (replaced by one naming only the referral) or email hash.
 * Invoices kept for the user while their referral was on its way
 * (./unreferredStore) are deleted. A receipt holding a hash of the account
 * id keeps a sign-up reported later from being recorded again. Delivered
 * again, nothing changes
 */
export const forgetReferredUser = (
  db: ChannelDb,
  organizationId: string,
  userId: string,
): Promise<{
  deleted: number;
  anonymized: number;
  unreferredInvoices: number;
}> =>
  withPartnersLock(db, organizationId, async (tx) => {
    await tx
      .insert(eventReceiptTable)
      .values({ organizationId, eventKey: deletedUserKey(userId) })
      .onConflictDoNothing();

    const ofUser = and(
      eq(referralTable.organizationId, organizationId),
      eq(referralTable.userId, userId),
    );

    const deleted = await tx
      .delete(referralTable)
      .where(
        and(
          ofUser,
          or(
            isNull(referralTable.firstPaidAt),
            isNull(referralTable.partnerId),
            and(
              isNotNull(referralTable.uncreditedReason),
              ne(referralTable.uncreditedReason, "partner_paused"),
            ),
          ),
        ),
      )
      .returning({ id: referralTable.id });

    const anonymized = await tx
      .update(referralTable)
      .set({
        userId: sql`'deleted:' || ${referralTable.id}::text`,
        emailSha256: null,
        updatedAt: now(),
      })
      .where(ofUser)
      .returning({ id: referralTable.id });

    const unreferredInvoices = await discardUnreferredInvoices(
      tx,
      organizationId,
      userId,
    );

    return {
      deleted: deleted.length,
      anonymized: anonymized.length,
      unreferredInvoices,
    };
  });

export interface InvoicePaidInput {
  invoiceId: string;
  /** The paying workspace's owner, matched against referred users */
  ownerUserId: string;
  /** Subscription-only amount in the currency's minor units */
  commissionableAmount: number;
  /** Uppercase ISO 4217 */
  currency: string;
  /** ISO time */
  paidAt: string;
}

type PaidOutcome =
  | "not_referred"
  | "nothing_to_credit"
  | "uncredited"
  | "outside_window"
  | "partner_inactive"
  | "duplicate"
  | "credited"
  | "review";

/**
 * Credit a referred customer's paid invoice. The first invoice with a
 * commissionable amount starts the program's recurring window (Mantle keeps
 * the earliest it sees); every invoice inside it becomes a conversion on the
 * invoice's day in the workspace's time zone, and the ledger re-rates the
 * partner, which creates its pending commission. An invoice in another
 * currency, or paid while the partner is paused, waits for review; one after
 * the partner ended earns nothing. A refund or chargeback that arrived before
 * the invoice is applied right after it is credited (./pendingApply).
 *
 * An invoice whose owner has no referral yet is kept (outcome `kept`,
 * ./unreferredStore) and credited when the referral is recorded, since
 * Gatekeeper may announce the sign-up after the first invoice is paid; one
 * of an account already deleted is not. Delivered again, nothing changes
 */
export const recordInvoicePaid = async (
  db: ChannelDb,
  organizationId: string,
  input: InvoicePaidInput,
): Promise<{ outcome: PaidOutcome | "kept"; events: CommissionEvent[] }> => {
  if (input.commissionableAmount <= 0)
    return { outcome: "nothing_to_credit", events: [] };

  return withPartnersLock(db, organizationId, async (tx) => {
    const credited = await creditInvoicePaid(tx, organizationId, input);
    if (credited.outcome !== "not_referred") return credited;

    if (await isDeletedUser(tx, organizationId, input.ownerUserId))
      return credited;

    await saveUnreferredInvoice(tx, organizationId, input.ownerUserId, {
      invoiceId: input.invoiceId,
      commissionableAmount: input.commissionableAmount,
      currency: input.currency,
      paidAt: input.paidAt,
    });

    return { outcome: "kept", events: [] };
  });
};

/**
 * Credit a paid invoice (see recordInvoicePaid) inside the ledger lock, the
 * one path for an invoice whether it arrives after its referral or is kept
 * until the referral is recorded
 */
const creditInvoicePaid = async (
  tx: LedgerTx,
  organizationId: string,
  input: InvoicePaidInput,
): Promise<{ outcome: PaidOutcome; events: CommissionEvent[] }> => {
  const none = (outcome: PaidOutcome) => ({ outcome, events: [] });

  if (input.commissionableAmount <= 0) return none("nothing_to_credit");

  const paidAt = sql`${input.paidAt}::timestamptz`;
  const [referral] = await tx
    .update(referralTable)
    .set({
      firstPaidAt: sql`least(coalesce(${referralTable.firstPaidAt}, ${paidAt}), ${paidAt})`,
      updatedAt: now(),
    })
    .where(
      and(
        eq(referralTable.organizationId, organizationId),
        eq(referralTable.userId, input.ownerUserId),
      ),
    )
    .returning({
      partnerId: referralTable.partnerId,
      referralCodeId: referralTable.referralCodeId,
      code: referralTable.code,
      uncreditedReason: referralTable.uncreditedReason,
      firstPaidAt: sql<string>`to_json(${referralTable.firstPaidAt}) #>> '{}'`,
    });

  if (!referral) return none("not_referred");
  // Sign-ups during a pause were once recorded uncredited; they earn like
  // any other, the pause check below holding their invoices for review
  if (
    !referral.partnerId ||
    (referral.uncreditedReason &&
      referral.uncreditedReason !== "partner_paused")
  )
    return none("uncredited");

  const [existing] = await tx
    .select({ id: conversionTable.id })
    .from(conversionTable)
    .where(
      and(
        eq(conversionTable.organizationId, organizationId),
        eq(conversionTable.channel, CHANNEL),
        eq(conversionTable.externalOrderId, input.invoiceId),
      ),
    );
  if (existing) return none("duplicate");

  const [partner] = await tx
    .select({
      programId: partnerTable.programId,
      status: partnerTable.status,
      endedOn: partnerTable.endedOn,
      pausedOn: partnerTable.pausedOn,
      recurringMonths: partnerProgramTable.recurringMonths,
    })
    .from(partnerTable)
    .innerJoin(
      partnerProgramTable,
      eq(partnerProgramTable.id, partnerTable.programId),
    )
    .where(eq(partnerTable.id, referral.partnerId));
  if (!partner) return none("uncredited");

  if (
    !paidWithinWindow(
      referral.firstPaidAt,
      input.paidAt,
      partner.recurringMonths,
    )
  )
    return none("outside_window");

  const context = await loadProgramContext(
    tx,
    organizationId,
    partner.programId,
  );
  const day = localDay(context.program.timeZone, new Date(input.paidAt));

  if (
    partner.status === "applied" ||
    (partner.endedOn !== null && day > partner.endedOn)
  )
    return none("partner_inactive");

  const currency = input.currency.toUpperCase();
  const reviewReason =
    currency !== context.program.currency
      ? ("currency" as const)
      : partner.pausedOn !== null && day >= partner.pausedOn
        ? ("partner_paused" as const)
        : null;
  const baseCents = minorToCents(input.commissionableAmount, currency);
  const amount = baseCents / 100;

  await tx
    .insert(conversionTable)
    .values({
      organizationId,
      programId: partner.programId,
      partnerId: referral.partnerId,
      referralCodeId: referral.referralCodeId,
      code: referral.code,
      channel: CHANNEL,
      source: "event",
      attribution: "link",
      externalOrderId: input.invoiceId,
      occurredOn: day,
      baseAmount: fromCents(baseCents),
      currency,
      state: reviewReason ? "review" : "counted",
      reviewReason,
      facts: {
        orderValue: amount,
        discount: 0,
        orderTotal: amount,
        adjustedTotal: null,
      },
    })
    .onConflictDoNothing();

  const events = await reratePartner(tx, context, referral.partnerId);

  return {
    outcome: reviewReason ? "review" : "credited",
    events: [
      ...events,
      ...(await applyPendingAdjustment(tx, {
        organizationId,
        channel: CHANNEL,
        externalOrderId: input.invoiceId,
      })),
    ],
  };
};

export interface InvoiceRefundedInput {
  invoiceId: string;
  /** Cumulative refunded amount on the charge, in minor units */
  amountRefunded: number;
  /** What the charge was for, in minor units */
  amountCharged: number;
  currency: string;
  fullyRefunded: boolean;
}

/** A refund on one channel's order, as the channel reports it */
export interface ChannelRefundInput {
  channel: "omni" | "halo";
  /** The conversion's external order id (Omni invoice id, Halo order id) */
  externalOrderId: string;
  /** Cumulative refunded amount, in minor units */
  amountRefunded: number;
  /**
   * What was charged, in minor units, when the channel reports it; else the
   * order total the conversion was credited with
   */
  amountCharged?: number;
  currency: string;
  fullyRefunded: boolean;
}

/**
 * Undo a refunded order's credit on a channel that reports refunds as events
 * (Omni invoices, Halo orders). A full refund excludes the conversion and
 * reverses its commission, a paid one too (it nets against the partner's
 * next payout), clearing a human's earlier decision. A partial refund of a
 * charge that paid for nothing but the credited base rebases the conversion
 * on what is left and keeps its state: a pending commission is re-rated on
 * the smaller base, and an approved or paid one is lowered with just the
 * difference reversed, a paid one netted from the partner's next payout.
 * One refunded down to nothing counts as a full refund. A partial refund of
 * a charge that also paid for something else (items the code does not
 * cover, other invoice lines, shipping, tax), or whose charge is unknown,
 * cannot say how much came off the base, so the sale waits for review
 * (reason `refunded`) with its pending or approved commission reversed,
 * until the owner counts it on the base that is left. Refunded
 * amounts are cumulative, so each partial refund is worked out from the
 * credited base: the same refund delivered again, or an older one after a
 * newer, changes nothing, and a conversion a human excluded stays excluded.
 *
 * A refund on an order not recorded as a sale yet (its paid or confirmed
 * event still on its way) is kept for it (outcome `pending`, ./pendingStore)
 * and applied when the sale is recorded, so the sale ends as if the refund
 * had arrived after it
 */
export const recordChannelRefund = (
  db: ChannelDb,
  organizationId: string,
  { channel, externalOrderId, ...refund }: ChannelRefundInput,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> =>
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

    if (conversion) return applyRefund(tx, organizationId, conversion, refund);

    const key = { organizationId, channel, externalOrderId };
    const kept = await loadPendingAdjustment(tx, key);
    if (refundSupersedes(kept.refund, refund))
      await savePendingAdjustment(tx, key, { ...kept, refund });

    return { outcome: "pending", events: [] };
  });

/**
 * Undo a refunded invoice's credit (see recordChannelRefund): a full refund
 * excludes the conversion and reverses its commission, a partial one earns
 * on what is left or, on an invoice with more than its commissionable lines,
 * waits for review
 */
export const recordInvoiceRefunded = (
  db: ChannelDb,
  organizationId: string,
  { invoiceId, amountCharged, ...input }: InvoiceRefundedInput,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> =>
  recordChannelRefund(db, organizationId, {
    ...input,
    channel: CHANNEL,
    externalOrderId: invoiceId,
    amountCharged,
  });
