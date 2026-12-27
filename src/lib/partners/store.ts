/**
 * The partner ledger's reads and writes: conversions and commissions are
 * written only here, so every write runs under one workspace lock and
 * persists what the engine (./engine) and the import planner (./importPlan)
 * decided
 */

import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import {
  channelOrderTable,
  commissionRuleTable,
  commissionTable,
  companyTable,
  conversionTable,
  partnerProgramTable,
  partnerTable,
  personTable,
  referralCodeTable,
} from "lib/db/schema";
import { legalName } from "lib/people/legalName";
import { localDay } from "lib/time/localDay";
import { workspaceTimeZone } from "lib/time/workspaceTimeZone";
import { commissionCents, rateConversions } from "./engine";

import type { ChannelDb } from "lib/channels/store";
import type { ConversionFacts } from "lib/db/schema";
import type { EngineConversion, Level } from "./engine";
import type {
  ExistingConversion,
  ImportPlan,
  ReviewReason,
} from "./importPlan";

/** A transaction on the partner ledger, holding the workspace's lock */
export type LedgerTx = Parameters<Parameters<ChannelDb["transaction"]>[0]>[0];

type ReversalReason = NonNullable<
  (typeof commissionTable.$inferSelect)["reversalReason"]
>;

/** A refused ledger change, with a plain message and a GraphQL error code */
export class PartnerLedgerError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "PartnerLedgerError";
    this.code = code;
  }
}

/** How a partner's commission is figured: a fixed rate, or levels */
export interface Rule {
  fixedRate: number | null;
  levels: Level[];
}

interface ContextPartner {
  id: string;
  name: string;
  status: (typeof partnerTable.$inferSelect)["status"];
  startedOn: string;
  endedOn: string | null;
  /** First day of the current pause, null when not paused */
  pausedOn: string | null;
  ownBuyerIds: string[];
  /** Highest approved sales the partner reached (level_sales), in cents */
  levelSalesCents: number;
}

/**
 * A rule with the first sale date it applies to. `rule` is null on a
 * partner's rule that returns them to the program's default
 */
interface DatedRule {
  /** YYYY-MM-DD */
  effectiveOn: string;
  rule: Rule | null;
}

export interface ProgramContext {
  program: {
    id: string;
    organizationId: string;
    currency: string;
    holdDays: number;
    minimumPayoutCents: number;
    /** The workspace's time zone, null for UTC */
    timeZone: string | null;
  };
  /** The workspace's day when the context was loaded (YYYY-MM-DD), in its time zone */
  today: string;
  /** The program's default rules, oldest effective first */
  defaultRules: DatedRule[];
  /** Partners' own rules in this program by partner id, oldest effective first */
  partnerRules: Map<string, DatedRule[]>;
  partners: ContextPartner[];
  /** Etsy codes of the program's partners, switched off ones too */
  codes: {
    code: string;
    referralCodeId: string;
    partnerId: string;
    active: boolean;
  }[];
  /** Etsy codes of partners in the workspace's other programs */
  otherProgramCodes: Set<string>;
}

/** A commission change to announce once the transaction commits */
export interface CommissionEvent {
  type:
    | "mantle.commission.created"
    | "mantle.commission.approved"
    | "mantle.commission.paid"
    | "mantle.commission.reversed";
  data: {
    id: string;
    organizationId: string;
    partnerId: string;
    conversionId: string;
    payoutId: string | null;
    amount: string;
    currency: string;
    rate: string;
    status: string;
    reversalReason: string | null;
  };
}

/** How an import or a human's exclusion reverses a commission, by review reason */
export const REVERSAL_REASON: Record<ReviewReason, ReversalReason> = {
  adjusted: "adjusted",
  cancelled: "refund",
  refunded: "refund",
  self_referral: "self_referral",
  currency: "other",
  partner_paused: "other",
  disputed: "chargeback",
  coverage_unknown: "other",
};

/** Join condition for a conversion's live (not reversed) commission, of which it has at most one */
const liveCommissionOf = (conversionId: typeof conversionTable.id | string) =>
  and(
    eq(commissionTable.conversionId, conversionId),
    ne(commissionTable.status, "reversed"),
  );

/** Largest id list sent in one statement */
const CHUNK = 1000;

const chunks = <T>(items: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK)
    out.push(items.slice(i, i + CHUNK));
  return out;
};

/** Numeric text from Postgres to whole cents */
export const toCents = (amount: string | number): number =>
  Math.round(Number(amount) * 100);

/** Whole cents to numeric(12,2) text */
export const fromCents = (cents: number): string => (cents / 100).toFixed(2);

/** A rate as numeric(5,4) text */
export const rateText = (rate: number) => rate.toFixed(4);

const DAY_MS = 86_400_000;

const addDays = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

export const now = () => new Date().toISOString();

/** A commission row as its event carries it (no buyer data) */
export const commissionEvent = (
  type: CommissionEvent["type"],
  row: typeof commissionTable.$inferSelect,
): CommissionEvent => ({
  type,
  data: {
    id: row.id,
    organizationId: row.organizationId,
    partnerId: row.partnerId,
    conversionId: row.conversionId,
    payoutId: row.payoutId ?? null,
    amount: row.amount,
    currency: row.currency,
    rate: row.rate,
    status: row.status,
    reversalReason: row.reversalReason ?? null,
  },
});

/**
 * Run `fn` in one transaction holding the workspace's partner ledger lock, so
 * imports, decisions, approvals and payouts of one workspace never interleave
 */
export const withPartnersLock = <T>(
  db: ChannelDb,
  organizationId: string,
  fn: (tx: LedgerTx) => Promise<T>,
): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`partners:${organizationId}`}))`,
    );
    return fn(tx);
  });

/**
 * The first sale date a rule row applies to (YYYY-MM-DD): its effective day,
 * else the day it was created. Only rules made before rules were dated lack
 * one, and their unique indexes read that day in UTC, so it stays UTC here
 */
export const ruleEffectiveOnSql = sql<string>`coalesce(${commissionRuleTable.effectiveOn}, (${commissionRuleTable.createdAt} at time zone 'UTC')::date)::text`;

const toRule = (row: {
  rate: string | null;
  levels: Level[] | null;
}): Rule | null => {
  if (row.rate === null && row.levels === null) return null;
  if (row.rate !== null) return { fixedRate: Number(row.rate), levels: [] };

  const levels = [...(row.levels ?? [])]
    .map((l) => ({ from: Number(l.from), rate: Number(l.rate) }))
    .sort((a, b) => a.from - b.from);
  const valid =
    levels[0]?.from === 0 &&
    levels.every((l) => Number.isFinite(l.from) && l.rate > 0 && l.rate <= 1);

  if (!valid)
    throw new PartnerLedgerError(
      "This program's commission levels must start at 0 and each rate must be above 0% and at most 100%",
      "INVALID_COMMISSION_RULE",
    );

  return { fixedRate: null, levels };
};

/**
 * A program with everything an import needs: its default rule, its partners'
 * own rules, its partners and their active codes. A partner's rule counts only
 * when it belongs to the partner's own program
 */
export const loadProgramContext = async (
  tx: LedgerTx,
  organizationId: string,
  programId: string,
): Promise<ProgramContext> => {
  const [program] = await tx
    .select()
    .from(partnerProgramTable)
    .where(
      and(
        eq(partnerProgramTable.id, programId),
        eq(partnerProgramTable.organizationId, organizationId),
      ),
    );

  if (!program)
    throw new PartnerLedgerError("Partner program not found", "NOT_FOUND");

  const partners = await tx
    .select({
      id: partnerTable.id,
      status: partnerTable.status,
      startedOn: partnerTable.startedOn,
      endedOn: partnerTable.endedOn,
      pausedOn: partnerTable.pausedOn,
      ownBuyerIds: partnerTable.ownBuyerIds,
      levelSales: partnerTable.levelSales,
      firstName: personTable.firstName,
      middleName: personTable.middleName,
      lastName: personTable.lastName,
      companyName: companyTable.name,
    })
    .from(partnerTable)
    .leftJoin(personTable, eq(personTable.id, partnerTable.personId))
    .leftJoin(companyTable, eq(companyTable.id, partnerTable.companyId))
    .where(
      and(
        eq(partnerTable.programId, programId),
        eq(partnerTable.organizationId, organizationId),
      ),
    );

  const rules = await tx
    .select({
      partnerId: commissionRuleTable.partnerId,
      rate: commissionRuleTable.rate,
      levels: commissionRuleTable.levels,
      effectiveOn: ruleEffectiveOnSql,
    })
    .from(commissionRuleTable)
    .where(
      and(
        eq(commissionRuleTable.programId, programId),
        eq(commissionRuleTable.organizationId, organizationId),
      ),
    );

  const partnerIds = new Set(partners.map((p) => p.id));
  const partnerRules = new Map<string, DatedRule[]>();
  const defaultRules: DatedRule[] = [];
  const dated = [...rules].sort((a, b) =>
    a.effectiveOn.localeCompare(b.effectiveOn),
  );

  for (const row of dated) {
    const { effectiveOn } = row;
    if (row.partnerId === null) {
      const rule = toRule(row);
      if (rule) defaultRules.push({ effectiveOn, rule });
    } else if (partnerIds.has(row.partnerId))
      partnerRules.set(row.partnerId, [
        ...(partnerRules.get(row.partnerId) ?? []),
        { effectiveOn, rule: toRule(row) },
      ]);
  }

  // Every Etsy code in the workspace: this program's partners' codes
  // attribute (or, switched off, are late uses), and other programs' are not
  // mistaken for shop-wide promos
  const workspaceCodes = await tx
    .select({
      code: referralCodeTable.code,
      referralCodeId: referralCodeTable.id,
      partnerId: referralCodeTable.partnerId,
      active: referralCodeTable.active,
    })
    .from(referralCodeTable)
    .where(
      and(
        eq(referralCodeTable.organizationId, organizationId),
        eq(referralCodeTable.channel, "etsy"),
      ),
    );
  const codes = workspaceCodes.filter((c) => partnerIds.has(c.partnerId));
  const timeZone = await workspaceTimeZone(tx, organizationId);

  return {
    program: {
      id: program.id,
      organizationId,
      currency: program.currency,
      holdDays: program.holdDays,
      minimumPayoutCents: toCents(program.minimumPayout),
      timeZone,
    },
    today: localDay(timeZone),
    defaultRules,
    partnerRules,
    partners: partners.map((p) => ({
      id: p.id,
      name:
        legalName(p.firstName, p.middleName, p.lastName) || p.companyName || "",
      status: p.status,
      startedOn: p.startedOn,
      endedOn: p.endedOn,
      pausedOn: p.pausedOn,
      ownBuyerIds: p.ownBuyerIds,
      levelSalesCents: toCents(p.levelSales),
    })),
    codes,
    otherProgramCodes: new Set(
      workspaceCodes
        .filter((c) => !partnerIds.has(c.partnerId))
        .map((c) => c.code.toUpperCase()),
    ),
  };
};

/** The latest of these rules in force on `day`, undefined when none is yet */
const inForce = (rules: DatedRule[], day: string): DatedRule | undefined =>
  rules.filter((r) => r.effectiveOn <= day).at(-1);

/**
 * The program's default rule in force on `day`. Its earliest rule also
 * covers sales before it, since the program had no other terms then
 */
const defaultRuleOn = (context: ProgramContext, day: string): Rule | null =>
  (inForce(context.defaultRules, day) ?? context.defaultRules[0])?.rule ?? null;

/**
 * The rule a partner earns under on a sale date: their own rule in force that
 * day, else the program's default in force that day. A partner whose own
 * rules are all later and whose program has no default falls back to their
 * earliest own rule. Null when no rule applies at all
 */
const ruleFor = (
  context: ProgramContext,
  partnerId: string,
  day: string = context.today,
): Rule | null => {
  const own = context.partnerRules.get(partnerId) ?? [];
  const current = inForce(own, day);

  if (current) return current.rule ?? defaultRuleOn(context, day);

  return defaultRuleOn(context, day) ?? own.find((r) => r.rule)?.rule ?? null;
};

/**
 * Whether any rule applies to a partner on some day: their own, or the
 * program's default
 */
export const hasRule = (context: ProgramContext, partnerId: string) =>
  context.defaultRules.length > 0 ||
  (context.partnerRules.get(partnerId) ?? []).some((r) => r.rule);

/**
 * How the engine rates a partner's sales: the rule in force on each sale
 * date (frozen rates aside), and the rule in force today for the rate their
 * next order earns. Null when no rule applies to them
 */
export const rulesFor = (context: ProgramContext, partnerId: string) => {
  const current = ruleFor(context, partnerId);
  if (!current) return null;

  return {
    current,
    ruleOn: (day: string) => ruleFor(context, partnerId, day) ?? current,
  };
};

/** The base Etsy reported for a conversion, from its stored facts */
const importedBaseCents = (facts: ConversionFacts) =>
  Math.max(0, toCents(facts.orderValue ?? 0) - toCents(facts.discount ?? 0));

/** Etsy's adjusted total from stored facts, in cents, null when none */
const importedAdjustedCents = (facts: ConversionFacts) =>
  facts.adjustedTotal === null || facts.adjustedTotal === undefined
    ? null
    : toCents(facts.adjustedTotal);

/**
 * The workspace's Etsy conversions for these orders, in any program, by
 * external order id, each with its live commission's status and whether one
 * was paid and taken back
 */
export const loadExistingConversions = async (
  tx: LedgerTx,
  organizationId: string,
  externalOrderIds: string[],
): Promise<Map<string, ExistingConversion>> => {
  const existing = new Map<string, ExistingConversion>();

  for (const ids of chunks(externalOrderIds)) {
    const rows = await tx
      .select({
        id: conversionTable.id,
        externalOrderId: conversionTable.externalOrderId,
        programId: conversionTable.programId,
        partnerId: conversionTable.partnerId,
        state: conversionTable.state,
        facts: conversionTable.facts,
        reviewReason: conversionTable.reviewReason,
        decidedAt: conversionTable.decidedAt,
        commissionStatus: commissionTable.status,
        paidTakenBack: sql<boolean>`exists (select 1 from commission taken where taken.conversion_id = ${conversionTable.id} and taken.status = 'reversed' and taken.paid_at is not null)`,
      })
      .from(conversionTable)
      .leftJoin(commissionTable, liveCommissionOf(conversionTable.id))
      .where(
        and(
          eq(conversionTable.organizationId, organizationId),
          eq(conversionTable.channel, "etsy"),
          inArray(conversionTable.externalOrderId, ids),
        ),
      );

    for (const row of rows) {
      const status = row.commissionStatus;
      existing.set(row.externalOrderId, {
        id: row.id,
        programId: row.programId,
        partnerId: row.partnerId,
        state: row.state,
        importedBaseCents: importedBaseCents(row.facts),
        importedAdjustedCents: importedAdjustedCents(row.facts),
        reviewReason: row.reviewReason,
        decidedAt: row.decidedAt,
        commissionStatus: status === "reversed" ? null : status,
        paidTakenBack: row.paidTakenBack === true,
      });
    }
  }

  return existing;
};

/**
 * Record orders that used a code after it stopped earning on the code
 * (merged by order id, so importing them again adds nothing)
 */
export const recordLateUses = async (
  tx: LedgerTx,
  lateUses: ImportPlan["lateUses"],
): Promise<void> => {
  const byCode = new Map<string, Record<string, string>>();
  for (const use of lateUses)
    byCode.set(use.referralCodeId, {
      ...byCode.get(use.referralCodeId),
      [use.externalOrderId]: use.saleDate,
    });

  for (const [referralCodeId, uses] of byCode)
    await tx
      .update(referralCodeTable)
      .set({
        lateUses: sql`${referralCodeTable.lateUses} || ${JSON.stringify(uses)}::jsonb`,
        updatedAt: now(),
      })
      .where(eq(referralCodeTable.id, referralCodeId));
};

/** Apply an import plan's conversion inserts and updates, returning the new conversion ids */
export const applyImportPlan = async (
  tx: LedgerTx,
  plan: ImportPlan,
  context: ProgramContext,
): Promise<{ insertedIds: string[]; events: CommissionEvent[] }> => {
  const { organizationId, id: programId } = context.program;
  const insertedIds: string[] = [];
  const events: CommissionEvent[] = [];

  for (const batch of chunks(plan.inserts)) {
    const rows = await tx
      .insert(conversionTable)
      .values(
        batch.map((i) => ({
          organizationId,
          programId,
          partnerId: i.partnerId,
          referralCodeId: i.referralCodeId,
          code: i.code,
          channel: "etsy" as const,
          source: "csv" as const,
          attribution: "code" as const,
          externalOrderId: i.externalOrderId,
          occurredOn: i.occurredOn,
          baseAmount: fromCents(i.baseCents),
          currency: i.currency,
          state: i.state,
          reviewReason: i.reviewReason,
          facts: i.facts,
        })),
      )
      .returning({ id: conversionTable.id });
    insertedIds.push(...rows.map((r) => r.id));
  }

  for (const u of plan.updates) {
    await tx
      .update(conversionTable)
      .set({
        state: u.state,
        reviewReason: u.reviewReason,
        baseAmount: fromCents(u.baseCents),
        facts: u.facts,
        updatedAt: now(),
        ...(u.clearsDecision ? { decidedBy: null, decidedAt: null } : {}),
      })
      .where(eq(conversionTable.id, u.conversionId));

    if (u.commission.action === "reverse")
      events.push(
        ...(await reverseCommission(
          tx,
          u.conversionId,
          u.commission.reason,
          u.commission.includePaid
            ? ["pending", "approved", "paid"]
            : ["pending", "approved"],
        )),
      );
    else if (u.commission.action === "rebase")
      events.push(
        ...(await rebaseFrozenCommission(
          tx,
          u.conversionId,
          u.baseCents,
          u.commission.reason,
        )),
      );
    else if (u.commission.action === "reopen")
      events.push(
        ...(await restoreCommission(tx, u.conversionId, u.baseCents)),
      );
  }

  return { insertedIds, events };
};

/** Reverse a conversion's commission when its status is one of `from` */
export const reverseCommission = async (
  tx: LedgerTx,
  conversionId: string,
  reason: ReversalReason,
  from: ("pending" | "approved" | "paid")[],
): Promise<CommissionEvent[]> => {
  const rows = await tx
    .update(commissionTable)
    .set({
      status: "reversed",
      reversalReason: reason,
      reversedAt: now(),
      updatedAt: now(),
    })
    .where(
      and(
        eq(commissionTable.conversionId, conversionId),
        inArray(commissionTable.status, from),
      ),
    )
    .returning();

  return rows.map((row) => commissionEvent("mantle.commission.reversed", row));
};

/**
 * Bring a conversion's approved or paid commission in line with its new base
 * (after a partial refund) at the commission's frozen rate. A lower base
 * lowers the commission, and just the difference is recorded as a reversed
 * commission beside it: on a paid one it keeps the payout and its paid time,
 * so it nets against the partner's next payout like any paid reversal. A
 * higher base reverses the commission whole (a paid one too, netted), and
 * re-rating gives the conversion a fresh pending one. A pending commission
 * is left to re-rating. Applied again with the same base, nothing changes
 */
export const rebaseFrozenCommission = async (
  tx: LedgerTx,
  conversionId: string,
  baseCents: number,
  reason: ReversalReason,
): Promise<CommissionEvent[]> => {
  const [live] = await tx
    .select()
    .from(commissionTable)
    .where(
      and(
        liveCommissionOf(conversionId),
        inArray(commissionTable.status, ["approved", "paid"]),
      ),
    );
  if (!live) return [];

  const currentCents = toCents(live.amount);
  const targetCents = commissionCents(baseCents, Number(live.rate));

  if (targetCents === currentCents) return [];
  if (targetCents > currentCents)
    return reverseCommission(tx, conversionId, reason, ["approved", "paid"]);

  const at = now();
  await tx
    .update(commissionTable)
    .set({ amount: fromCents(targetCents), updatedAt: at })
    .where(eq(commissionTable.id, live.id));

  const [difference] = await tx
    .insert(commissionTable)
    .values({
      organizationId: live.organizationId,
      conversionId,
      partnerId: live.partnerId,
      amount: fromCents(currentCents - targetCents),
      rate: live.rate,
      currency: live.currency,
      status: "reversed",
      holdUntil: live.holdUntil,
      approvedAt: live.approvedAt,
      paidAt: live.paidAt,
      payoutId: live.payoutId,
      reversedAt: at,
      reversalReason: reason,
    })
    .returning();

  return difference
    ? [commissionEvent("mantle.commission.reversed", difference)]
    : [];
};

/**
 * Reopen a conversion's latest reversed, never paid commission as pending,
 * unless it already has a live one; re-rating then sets its amount. A
 * reversed paid one stays as it is (its reversal nets against the partner's
 * payouts); see restoreCommission for a sale counted again after one
 */
const reopenCommission = async (
  tx: LedgerTx,
  conversionId: string,
): Promise<CommissionEvent[]> => {
  const [live] = await tx
    .select({ id: commissionTable.id })
    .from(commissionTable)
    .where(liveCommissionOf(conversionId));
  if (live) return [];

  const [latest] = await tx
    .select({ id: commissionTable.id })
    .from(commissionTable)
    .where(
      and(
        eq(commissionTable.conversionId, conversionId),
        eq(commissionTable.status, "reversed"),
        isNull(commissionTable.paidAt),
      ),
    )
    .orderBy(sql`${commissionTable.reversedAt} desc nulls last`)
    .limit(1);
  if (!latest) return [];

  const rows = await tx
    .update(commissionTable)
    .set({
      status: "pending",
      reversalReason: null,
      reversedAt: null,
      approvedAt: null,
      updatedAt: now(),
    })
    .where(
      and(
        eq(commissionTable.id, latest.id),
        eq(commissionTable.status, "reversed"),
      ),
    )
    .returning();

  return rows.map((row) => commissionEvent("mantle.commission.created", row));
};

/**
 * Give a conversion counted again (a dispute won, a review counted, an
 * import that clears its doubt) its commission back, on a base of
 * `baseCents`. One reversed before it was paid is reopened as pending
 * (reopenCommission). One reversed after it was paid already came off the
 * partner's balance, so it was or will be taken off one payment and listed
 * on its statement: the sale earns a fresh approved commission at the rate
 * it was paid at, which the next payment covers like any other, so nothing
 * is netted twice and nothing is paid twice. Nothing changes while the
 * conversion has a live commission
 */
export const restoreCommission = async (
  tx: LedgerTx,
  conversionId: string,
  baseCents: number,
): Promise<CommissionEvent[]> => {
  const [live] = await tx
    .select({ id: commissionTable.id })
    .from(commissionTable)
    .where(liveCommissionOf(conversionId));
  if (live) return [];

  const [latest] = await tx
    .select()
    .from(commissionTable)
    .where(
      and(
        eq(commissionTable.conversionId, conversionId),
        eq(commissionTable.status, "reversed"),
      ),
    )
    .orderBy(
      sql`${commissionTable.reversedAt} desc nulls last`,
      desc(commissionTable.createdAt),
    )
    .limit(1);

  if (!latest?.paidAt) return reopenCommission(tx, conversionId);

  const approvedAt = now();
  const [issued] = await tx
    .insert(commissionTable)
    .values({
      organizationId: latest.organizationId,
      conversionId,
      partnerId: latest.partnerId,
      amount: fromCents(commissionCents(baseCents, Number(latest.rate))),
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
 * A partner's conversions with their commissions, as the engine reads them:
 * approved and paid commissions count toward the level and keep their rate
 * (frozen). Level sales are read fresh, since they may have moved since the
 * program context was loaded
 */
export const loadPartnerLedger = async (
  tx: LedgerTx,
  organizationId: string,
  partnerId: string,
) => {
  const [levelRow] = await tx
    .select({ levelSales: partnerTable.levelSales })
    .from(partnerTable)
    .where(eq(partnerTable.id, partnerId));

  const rows = await tx
    .select({
      id: conversionTable.id,
      externalOrderId: conversionTable.externalOrderId,
      occurredOn: conversionTable.occurredOn,
      baseAmount: conversionTable.baseAmount,
      state: conversionTable.state,
      commission: commissionTable,
    })
    .from(conversionTable)
    .leftJoin(commissionTable, liveCommissionOf(conversionTable.id))
    .where(
      and(
        eq(conversionTable.partnerId, partnerId),
        eq(conversionTable.organizationId, organizationId),
      ),
    );

  const frozenRates = new Map<string, number>();
  const input: EngineConversion[] = rows.map((row) => {
    const status = row.commission?.status;
    const approved = status === "approved" || status === "paid";

    if (approved && row.commission)
      frozenRates.set(row.id, Number(row.commission.rate));

    return {
      id: row.id,
      externalOrderId: row.externalOrderId,
      occurredOn: row.occurredOn,
      baseCents: toCents(row.baseAmount),
      counted: row.state === "counted",
      approved,
    };
  });

  return {
    rows,
    input,
    frozenRates,
    levelSalesCents: levelRow ? toCents(levelRow.levelSales) : null,
  };
};

/**
 * Re-rate a partner's pending commissions with the engine and create the
 * commission of every counted conversion that has none. Each sale earns
 * under the rule in force on its sale date, so a rule change never reaches
 * orders made before it. Approved and paid commissions keep their rate
 * (frozen), and the level never drops below the partner's level sales. A
 * partner with no rule earns nothing yet
 */
export const reratePartner = async (
  tx: LedgerTx,
  context: ProgramContext,
  partnerId: string,
): Promise<CommissionEvent[]> => {
  const rules = rulesFor(context, partnerId);
  const partner = context.partners.find((p) => p.id === partnerId);

  if (!rules || !partner) return [];

  const { rows, input, frozenRates, levelSalesCents } = await loadPartnerLedger(
    tx,
    context.program.organizationId,
    partnerId,
  );

  const rated = rateConversions(
    input,
    {
      fixedRate: rules.current.fixedRate,
      ruleOn: rules.ruleOn,
      frozenRates,
      floorSalesCents: levelSalesCents ?? partner.levelSalesCents,
    },
    rules.current.levels,
  );

  const byId = new Map(rows.map((row) => [row.id, row]));
  const events: CommissionEvent[] = [];

  for (const c of rated.conversions) {
    const row = byId.get(c.id);
    const amount = fromCents(c.commissionCents);
    const rate = rateText(c.rate);

    if (!row?.commission) {
      const [created] = await tx
        .insert(commissionTable)
        .values({
          organizationId: context.program.organizationId,
          conversionId: c.id,
          partnerId,
          amount,
          rate,
          currency: context.program.currency,
          status: "pending",
          holdUntil: addDays(c.occurredOn, context.program.holdDays),
        })
        .returning();
      if (created)
        events.push(commissionEvent("mantle.commission.created", created));
      continue;
    }

    const current = row.commission;
    if (
      current.status === "pending" &&
      (toCents(current.amount) !== c.commissionCents ||
        rateText(Number(current.rate)) !== rate)
    ) {
      await tx
        .update(commissionTable)
        .set({ amount, rate, updatedAt: now() })
        .where(
          and(
            eq(commissionTable.id, current.id),
            eq(commissionTable.status, "pending"),
          ),
        );
    }
  }

  return events;
};

/** Synced Etsy orders (channel_order) for these receipts, by receipt id */
export const loadSyncedOrders = async (
  tx: LedgerTx,
  organizationId: string,
  receiptIds: string[],
): Promise<Map<string, { status: string; etsyStatus: string | null }>> => {
  const synced = new Map<
    string,
    { status: string; etsyStatus: string | null }
  >();

  for (const ids of chunks(receiptIds)) {
    const rows = await tx
      .select({
        externalId: channelOrderTable.externalId,
        status: channelOrderTable.status,
        etsyStatus: sql<
          string | null
        >`${channelOrderTable.metadata}->>'etsyStatus'`,
      })
      .from(channelOrderTable)
      .where(
        and(
          eq(channelOrderTable.organizationId, organizationId),
          eq(channelOrderTable.provider, "etsy"),
          inArray(channelOrderTable.externalId, ids),
        ),
      );

    for (const row of rows)
      synced.set(row.externalId, {
        status: row.status,
        etsyStatus: row.etsyStatus,
      });
  }

  return synced;
};

/** Commissions of these conversions, summed per partner in cents */
export const commissionCentsByPartner = async (
  tx: LedgerTx,
  conversionIds: string[],
): Promise<Map<string, number>> => {
  const totals = new Map<string, number>();

  for (const ids of chunks(conversionIds)) {
    const rows = await tx
      .select({
        partnerId: commissionTable.partnerId,
        amount: commissionTable.amount,
      })
      .from(commissionTable)
      .where(inArray(commissionTable.conversionId, ids));

    for (const row of rows)
      totals.set(
        row.partnerId,
        (totals.get(row.partnerId) ?? 0) + toCents(row.amount),
      );
  }

  return totals;
};
