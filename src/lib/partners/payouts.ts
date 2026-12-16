/**
 * Partner ledger operations after a sale is attributed: approving
 * commissions once their hold ends, and statements of what each partner
 * earned, was paid and is owed. Each runs in one transaction under the
 * workspace's partner lock (./store), and returns the commission events to
 * emit once it commits. Callers check who may run them
 */

import { and, eq, isNull, sql } from "drizzle-orm";

import { commissionTable, partnerTable, payoutTable } from "lib/db/schema";
import { buildStatement, isDue, rateConversions } from "./engine";
import {
  PartnerLedgerError,
  commissionEvent,
  fromCents,
  loadPartnerLedger,
  loadProgramContext,
  now,
  rateText,
  reratePartner,
  ruleFor,
  toCents,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type { CommissionEvent, LedgerTx, ProgramContext } from "./store";

/** Today as a UTC date (YYYY-MM-DD) */
const today = () => new Date().toISOString().slice(0, 10);

/** A YYYY-MM-DD date, or today when none is given */
const parseDay = (value: string | null | undefined, field: string): string => {
  if (value === null || value === undefined || value === "") return today();

  const day = value.trim();
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);

  if (!valid)
    throw new PartnerLedgerError(
      `Enter the ${field} as a date, e.g. 2027-01-15`,
      "INVALID_DATE",
    );

  return day;
};

/**
 * Approve one partner's pending commissions that are past their hold as of
 * `asOf`, in sale order. Each takes its rate as it is approved: the level
 * reached by the sales approved before it (those approved earlier in this
 * run too), never below the partner's level sales; then it is frozen. The
 * partner's level sales rise to their approved sales and never drop. A
 * partner with no commission rule waits for one
 */
const approvePartner = async (
  tx: LedgerTx,
  context: ProgramContext,
  partnerId: string,
  asOf: string,
): Promise<CommissionEvent[]> => {
  const rule = ruleFor(context, partnerId);
  if (!rule) return [];

  const { organizationId, holdDays } = context.program;
  const { rows, input, frozenRates, levelSalesCents } = await loadPartnerLedger(
    tx,
    organizationId,
    partnerId,
  );

  const due = new Set(
    rows
      .filter(
        (row) =>
          row.state === "counted" &&
          row.commission?.status === "pending" &&
          isDue(row.occurredOn, asOf, holdDays),
      )
      .map((row) => row.id),
  );
  if (!due.size) return [];

  const rated = rateConversions(
    input.map((c) => (due.has(c.id) ? { ...c, approved: true } : c)),
    {
      fixedRate: rule.fixedRate,
      frozenRates,
      floorSalesCents: levelSalesCents ?? 0,
    },
    rule.levels,
  );

  const byId = new Map(rows.map((row) => [row.id, row]));
  const events: CommissionEvent[] = [];
  const approvedAt = now();

  for (const c of rated.conversions) {
    const commission = byId.get(c.id)?.commission;
    if (!due.has(c.id) || !commission) continue;

    const [approved] = await tx
      .update(commissionTable)
      .set({
        status: "approved",
        rate: rateText(c.rate),
        amount: fromCents(c.commissionCents),
        approvedAt,
        updatedAt: approvedAt,
      })
      .where(
        and(
          eq(commissionTable.id, commission.id),
          eq(commissionTable.status, "pending"),
        ),
      )
      .returning();
    if (approved)
      events.push(commissionEvent("mantle.commission.approved", approved));
  }

  await tx
    .update(partnerTable)
    .set({
      levelSales: sql`greatest(${partnerTable.levelSales}, ${fromCents(rated.levelSalesCents)}::numeric)`,
      updatedAt: approvedAt,
    })
    .where(eq(partnerTable.id, partnerId));

  return events;
};

interface ApproveInput {
  organizationId: string;
  programId: string;
  /** YYYY-MM-DD; today (UTC) when omitted */
  asOf?: string | null;
}

/**
 * Approve every pending commission in a program that is past its hold as of
 * `asOf`, then re-rate each partner's remaining pending commissions at the
 * level now reached. Idempotent: approving again approves nothing new
 */
export const approveCommissions = (
  db: ChannelDb,
  input: ApproveInput,
): Promise<{
  result: { approvedCount: number; approvedAmount: string };
  events: CommissionEvent[];
}> => {
  const asOf = parseDay(input.asOf, "approval date");

  return withPartnersLock(db, input.organizationId, async (tx) => {
    const context = await loadProgramContext(
      tx,
      input.organizationId,
      input.programId,
    );
    const events: CommissionEvent[] = [];

    for (const partner of context.partners) {
      events.push(...(await approvePartner(tx, context, partner.id, asOf)));
      events.push(...(await reratePartner(tx, context, partner.id)));
    }

    const approved = events.filter(
      (e) => e.type === "mantle.commission.approved",
    );
    const approvedCents = approved.reduce(
      (sum, e) => sum + toCents(e.data.amount),
      0,
    );

    return {
      result: {
        approvedCount: approved.length,
        approvedAmount: fromCents(approvedCents),
      },
      events,
    };
  });
};

/** What a partner earned, was paid and is owed, in dollars */
export interface PartnerStatement {
  partnerId: string;
  partnerName: string;
  /** Every counted sale */
  lifetimeSales: string;
  /** The highest approved sales reached, which sets the level */
  levelSales: string;
  /** The rate the partner's next order earns, as a fraction */
  currentRate: string;
  /** Approved and paid commissions */
  earned: string;
  /** Payouts, not counting voided ones */
  paid: string;
  /** Earned less paid; negative when a paid commission was reversed */
  owed: string;
  /** Owed reaches the program's minimum payout */
  payNow: boolean;
  pendingCount: number;
  pendingAmount: string;
  /** Pending commissions past their hold, waiting to be approved */
  dueCount: number;
  reviewCount: number;
  /** Counted conversions */
  conversionCount: number;
}

/**
 * One partner's statement as of a day, from the engine (./engine) over the
 * ledger: a commission is approved when its status is approved or paid, and
 * the partner's level sales are the floor of their level. Excluded
 * conversions are left out. A partner with no commission rule earns nothing
 */
const statementFor = async (
  tx: LedgerTx,
  context: ProgramContext,
  partner: ProgramContext["partners"][number],
  asOf: string,
) => {
  const rule = ruleFor(context, partner.id);
  const { rows, input, frozenRates, levelSalesCents } = await loadPartnerLedger(
    tx,
    context.program.organizationId,
    partner.id,
  );
  const excluded = new Set(
    rows.filter((row) => row.state === "excluded").map((row) => row.id),
  );

  const payouts = await tx
    .select({ amount: payoutTable.amount })
    .from(payoutTable)
    .where(
      and(eq(payoutTable.partnerId, partner.id), isNull(payoutTable.voidedAt)),
    );

  const statement = buildStatement(
    input.filter((c) => !excluded.has(c.id)),
    {
      fixedRate: rule ? rule.fixedRate : 0,
      frozenRates,
      floorSalesCents: levelSalesCents ?? partner.levelSalesCents,
    },
    payouts.map((p) => toCents(p.amount)),
    {
      holdDays: context.program.holdDays,
      minimumPayoutCents: context.program.minimumPayoutCents,
      levels: rule?.levels ?? [],
    },
    asOf,
  );

  const summary: PartnerStatement = {
    partnerId: partner.id,
    partnerName: partner.name,
    lifetimeSales: fromCents(statement.lifetimeSalesCents),
    levelSales: fromCents(statement.levelSalesCents),
    currentRate: rateText(statement.currentRate),
    earned: fromCents(statement.earnedCents),
    paid: fromCents(statement.paidCents),
    owed: fromCents(statement.owedCents),
    payNow: statement.payNow,
    pendingCount: statement.pending.length,
    pendingAmount: fromCents(
      statement.pending.reduce((sum, c) => sum + c.commissionCents, 0),
    ),
    dueCount: statement.pending.filter((c) =>
      isDue(c.occurredOn, asOf, context.program.holdDays),
    ).length,
    reviewCount: statement.review.length,
    conversionCount: statement.eligible.length + statement.pending.length,
  };

  return { summary, owedCents: statement.owedCents };
};

/**
 * Every partner's statement in a program as of a day (today when omitted),
 * by partner name. Reads only, so it needs no lock
 */
export const partnerStatements = (
  db: ChannelDb,
  organizationId: string,
  programId: string,
  asOf?: string | null,
): Promise<PartnerStatement[]> => {
  const day = parseDay(asOf, "statement date");

  return db.transaction(async (tx) => {
    const context = await loadProgramContext(tx, organizationId, programId);
    const statements: PartnerStatement[] = [];

    for (const partner of context.partners)
      statements.push((await statementFor(tx, context, partner, day)).summary);

    return statements.sort(
      (a, b) =>
        a.partnerName.localeCompare(b.partnerName) ||
        a.partnerId.localeCompare(b.partnerId),
    );
  });
};
