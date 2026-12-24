/**
 * Subscription referrals for Omni's own partner program: a customer who signs
 * up through a partner's `?ref=<code>` link is recorded as their referral,
 * and each of the customer's paid invoices inside the program's recurring
 * window becomes a conversion the partner ledger (./store) commissions at the
 * partner's rate, held for the program's hold days. Refunds undo it: a full
 * refund excludes the conversion and reverses its commission (a paid one
 * too, netted from the next payout), and a partial one earns on what is
 * left, any difference already paid netted the same way. Amounts arrive in
 * the currency's minor units.
 *
 * A referred customer who deletes their account is forgotten
 * (forgetReferredUser): a referral that cannot have earned anything is
 * deleted, and one that did keeps its commission records without the
 * account's id or email hash.
 *
 * Fed by POST /webhooks/omni-partners (./omniPartnersWebhook). Every write is
 * idempotent: one referral per user, one conversion per invoice
 */

import { createHash } from "node:crypto";

import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";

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
import { hashEmail, minorToCents, paidWithinWindow } from "./recurring";
import {
  fromCents,
  loadProgramContext,
  now,
  rebaseFrozenCommission,
  reratePartner,
  reverseCommission,
  toCents,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type {
  ConversionFacts,
  REFERRAL_UNCREDITED_REASONS,
} from "lib/db/schema";
import type { CommissionEvent } from "./store";

type UncreditedReason = (typeof REFERRAL_UNCREDITED_REASONS)[number];

/** Conversions of subscription invoices live on their own channel */
const CHANNEL = "omni";

export interface ReferralInput {
  userId: string;
  /** Lowercased, as the link carried it */
  code: string;
  /** Hex SHA-256 of the user's lowercased, trimmed email, null when unknown */
  emailSha256: string | null;
  /** ISO time */
  referredAt: string;
}

/**
 * The receipt kept once a user's account is deleted, so a sign-up reported
 * after the deletion is not recorded again. Holds a hash of the account id,
 * never the id
 */
const deletedUserKey = (userId: string) =>
  `gatekeeper.user.deleted:${createHash("sha256").update(userId).digest("hex")}`;

/**
 * Record a sign-up through a partner's link. A code no partner in the
 * workspace holds is skipped and nothing is kept, as is a sign-up of an
 * account already deleted. A known code is recorded
 * with its partner, earning nothing (with the reason) when the user's email
 * is one of the partner's own, the code is switched off, or they were not an
 * approved partner on the day (not approved yet, removed, or outside their
 * dates). A sign-up while the partner is paused is credited to them: a pause
 * only holds commissions while it is looked into, so the invoices it brings
 * wait for review while the partner stays paused (recordInvoicePaid). The
 * first referral of a user stands
 */
export const recordReferral = async (
  db: ChannelDb,
  organizationId: string,
  input: ReferralInput,
): Promise<
  UncreditedReason | "credited" | "unknown_code" | "duplicate" | "deleted_user"
> => {
  const [deleted] = await db
    .select({ key: eventReceiptTable.eventKey })
    .from(eventReceiptTable)
    .where(
      and(
        eq(eventReceiptTable.organizationId, organizationId),
        eq(eventReceiptTable.eventKey, deletedUserKey(input.userId)),
      ),
    );
  if (deleted) return "deleted_user";

  const [match] = await db
    .select({
      referralCodeId: referralCodeTable.id,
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
        eq(referralCodeTable.code, input.code.toUpperCase()),
      ),
    );

  if (!match) return "unknown_code";

  const day = await workspaceDay(
    db,
    organizationId,
    new Date(input.referredAt),
  );
  const ownEmail =
    input.emailSha256 !== null &&
    (match.emails ?? []).some(
      (email) => hashEmail(email) === input.emailSha256,
    );

  let reason: UncreditedReason | null = null;
  if (ownEmail) reason = "self_referral";
  else if (!match.active) reason = "code_inactive";
  else if (
    (match.status !== "approved" && match.status !== "paused") ||
    day < match.startedOn ||
    (match.endedOn !== null && day > match.endedOn)
  )
    reason = "partner_inactive";

  const inserted = await db
    .insert(referralTable)
    .values({
      organizationId,
      userId: input.userId,
      partnerId: match.partnerId,
      referralCodeId: match.referralCodeId,
      code: input.code,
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
 * account's id (replaced by one naming only the referral) or email hash. A
 * receipt holding a hash of the account id keeps a sign-up reported later
 * from being recorded again. Delivered again, nothing changes
 */
export const forgetReferredUser = (
  db: ChannelDb,
  organizationId: string,
  userId: string,
): Promise<{ deleted: number; anonymized: number }> =>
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

    return { deleted: deleted.length, anonymized: anonymized.length };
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
 * the partner ended earns nothing. Delivered again, nothing changes
 */
export const recordInvoicePaid = async (
  db: ChannelDb,
  organizationId: string,
  input: InvoicePaidInput,
): Promise<{ outcome: PaidOutcome; events: CommissionEvent[] }> => {
  const none = (outcome: PaidOutcome) => ({ outcome, events: [] });

  if (input.commissionableAmount <= 0) return none("nothing_to_credit");

  return withPartnersLock(db, organizationId, async (tx) => {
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

    return {
      outcome: reviewReason ? "review" : "credited",
      events: await reratePartner(tx, context, referral.partnerId),
    };
  });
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

export type RefundOutcome =
  | "not_credited"
  | "unchanged"
  | "excluded"
  | "reduced"
  | "review";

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
 * Undo a refunded order's credit on a channel that reports refunds as events
 * (Omni invoices, Halo orders). A full refund excludes the conversion and
 * reverses its commission, a paid one too (it nets against the partner's
 * next payout), clearing a human's earlier decision. A partial refund
 * rebases the conversion on what is left (see remainingBaseCents) and keeps
 * its state: a pending commission is re-rated on the smaller base, and an
 * approved or paid one is lowered with just the difference reversed, a paid
 * one netted from the partner's next payout. One refunded down to nothing
 * counts as a full refund, and one whose charge is unknown waits for review
 * (reason `refunded`) with its pending or approved commission reversed.
 * Refunded amounts are cumulative, so each partial refund is worked out from
 * the credited base: the same refund delivered again, or an older one after
 * a newer, changes nothing, and a conversion a human excluded stays excluded
 */
export const recordChannelRefund = (
  db: ChannelDb,
  organizationId: string,
  input: ChannelRefundInput,
): Promise<{ outcome: RefundOutcome; events: CommissionEvent[] }> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const [conversion] = await tx
      .select()
      .from(conversionTable)
      .where(
        and(
          eq(conversionTable.organizationId, organizationId),
          eq(conversionTable.channel, input.channel),
          eq(conversionTable.externalOrderId, input.externalOrderId),
        ),
      );

    if (!conversion) return { outcome: "not_credited", events: [] };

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
  });

/**
 * Undo a refunded invoice's credit (see recordChannelRefund): a full refund
 * excludes the conversion and reverses its commission, a partial one earns
 * on what is left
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
