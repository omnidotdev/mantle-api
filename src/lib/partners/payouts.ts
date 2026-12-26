/**
 * Partner ledger operations after a sale is attributed: approving
 * commissions once their hold ends, statements of what each partner earned,
 * was paid and is owed, recording and voiding payouts, and reversing a
 * commission by hand. Each runs in one transaction under the
 * workspace's partner lock (./store), and returns the commission events to
 * emit once it commits. Callers check who may run them
 */

import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import {
  commissionTable,
  conversionTable,
  partnerTable,
  payoutTable,
} from "lib/db/schema";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import { buildStatement, isDue, rateConversions } from "./engine";
import { checkSyncedOrders, dueOrderIds } from "./orderChecks";
import {
  PartnerLedgerError,
  commissionEvent,
  fromCents,
  loadPartnerLedger,
  loadProgramContext,
  now,
  rateText,
  reratePartner,
  reverseCommission,
  rulesFor,
  toCents,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type { PayoutStatementLines } from "lib/db/schema";
import type { SaleChannel } from "./emails";
import type { CheckOrders, OrderState } from "./orderChecks";
import type { CommissionEvent, LedgerTx, ProgramContext } from "./store";

/**
 * A YYYY-MM-DD date, or the workspace's today (in its time zone) when none is
 * given
 */
const parseDay = async (
  db: ChannelDb,
  organizationId: string,
  value: string | null | undefined,
  field: string,
): Promise<string> => {
  if (value === null || value === undefined || value === "")
    return workspaceDay(db, organizationId);

  const day = value.trim();
  const time = Date.parse(`${day}T00:00:00Z`);
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    !Number.isNaN(time) &&
    new Date(time).toISOString().startsWith(day);

  if (!valid)
    throw new PartnerLedgerError(
      `Enter the ${field} as a date, e.g. 2027-01-15`,
      "INVALID_DATE",
    );

  return day;
};

/** Where an order Etsy reports refunded or cancelled goes instead of approval */
const NOT_APPROVED: Record<
  Exclude<OrderState, "ok" | "unverified">,
  {
    state: "excluded" | "review";
    reviewReason: "cancelled" | "refunded";
  }
> = {
  cancelled: { state: "excluded", reviewReason: "cancelled" },
  refunded: { state: "excluded", reviewReason: "refunded" },
  // Counted again on the reduced item total once the owner reviews it
  partially_refunded: { state: "review", reviewReason: "refunded" },
};

/**
 * Approve one partner's pending commissions that are past their hold as of
 * `asOf`, in sale order. Before approving, each order's state is checked
 * (`orderStates`, by Etsy order id): one Etsy reports cancelled or fully
 * refunded is reversed and stops counting, a partly refunded one goes to
 * review, and one that could not be checked waits for the next run. Each
 * approved one takes its rate as it is approved: the rule in force on its
 * sale date, at the level reached by the sales approved before it (those
 * approved earlier in this run too), never below the partner's level sales;
 * then it is frozen. The partner's level sales rise to their approved sales
 * and never drop. A partner with no commission rule waits for one. A pause
 * holds only the commissions involved, as the partner agreement says: those
 * on sales from the pause's first day on wait until the owner resumes or
 * reverses them, while sales made before it are approved as usual (a sale
 * under review never is). A paused partner with no first day of the pause
 * recorded has every commission held
 */
const approvePartner = async (
  tx: LedgerTx,
  context: ProgramContext,
  partnerId: string,
  asOf: string,
  orderStates: ReadonlyMap<string, OrderState>,
): Promise<CommissionEvent[]> => {
  const rules = rulesFor(context, partnerId);
  const partner = context.partners.find((p) => p.id === partnerId);
  if (!rules || !partner) return [];

  // Sales from the pause's first day on are the ones a pause holds
  const heldFrom =
    partner.status === "paused" ? (partner.pausedOn ?? "") : null;

  const { organizationId, holdDays } = context.program;
  const { rows, input, frozenRates, levelSalesCents } = await loadPartnerLedger(
    tx,
    organizationId,
    partnerId,
  );

  const events: CommissionEvent[] = [];
  const due = new Set<string>();
  // Reversed here, so they no longer count toward the level
  const stopped = new Set<string>();

  for (const row of rows) {
    if (
      row.state !== "counted" ||
      row.commission?.status !== "pending" ||
      !isDue(row.occurredOn, asOf, holdDays) ||
      (heldFrom !== null && row.occurredOn >= heldFrom)
    )
      continue;

    // Not checked (Etsy unreachable, or new since the check): try next run
    const state = orderStates.get(row.externalOrderId) ?? "unverified";
    if (state === "unverified") continue;
    if (state === "ok") {
      due.add(row.id);
      continue;
    }

    const target = NOT_APPROVED[state];
    await tx
      .update(conversionTable)
      .set({ ...target, updatedAt: now() })
      .where(eq(conversionTable.id, row.id));
    events.push(
      ...(await reverseCommission(tx, row.id, "refund", ["pending"])),
    );
    stopped.add(row.id);
  }
  if (!due.size) return events;

  const rated = rateConversions(
    input
      .filter((c) => !stopped.has(c.id))
      .map((c) => (due.has(c.id) ? { ...c, approved: true } : c)),
    {
      fixedRate: rules.current.fixedRate,
      ruleOn: rules.ruleOn,
      frozenRates,
      floorSalesCents: levelSalesCents ?? 0,
    },
    rules.current.levels,
  );

  const byId = new Map(rows.map((row) => [row.id, row]));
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
  /** YYYY-MM-DD; the workspace's today (in its time zone) when omitted */
  asOf?: string | null;
}

/**
 * Approve every pending commission in a program that is past its hold as of
 * `asOf`, then re-rate each partner's remaining pending commissions at the
 * level now reached. The orders due are checked first (`checkOrders`, by
 * default against Etsy when the workspace has it connected, else the orders
 * synced from it), outside the lock since it may call Etsy. Idempotent:
 * approving again approves nothing new
 */
export const approveCommissions = async (
  db: ChannelDb,
  input: ApproveInput,
  checkOrders: CheckOrders = checkSyncedOrders,
): Promise<{
  result: { approvedCount: number; approvedAmount: string };
  events: CommissionEvent[];
}> => {
  const asOf = await parseDay(
    db,
    input.organizationId,
    input.asOf,
    "approval date",
  );
  const orderIds = await dueOrderIds(
    db,
    input.organizationId,
    input.programId,
    asOf,
  );
  const orderStates = new Map<string, OrderState>(
    orderIds.etsy.length
      ? await checkOrders(db, input.organizationId, orderIds.etsy)
      : [],
  );
  // Their channel already reported any refund or cancel as an event
  for (const id of orderIds.reported) orderStates.set(id, "ok");

  return withPartnersLock(db, input.organizationId, async (tx) => {
    const context = await loadProgramContext(
      tx,
      input.organizationId,
      input.programId,
    );
    const events: CommissionEvent[] = [];

    for (const partner of context.partners) {
      events.push(
        ...(await approvePartner(tx, context, partner.id, asOf, orderStates)),
      );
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
  /**
   * Earned less paid; negative when a paid commission was reversed, which
   * the next payout nets. Never negative for a removed partner: what they
   * still owe is written off
   */
  owed: string;
  /**
   * Paid commissions reversed later (refunds, chargebacks, fraud), already
   * taken out of earned: each nets against the partner's next payout once
   */
  clawedBack: string;
  /** A removed partner's negative balance, written off rather than asked back */
  writtenOff: string;
  /**
   * Owed reaches the program's minimum payout, or this is an ended partner's
   * final payment
   */
  payNow: boolean;
  /**
   * The partner ended (removed, or past their end date) and nothing of theirs
   * is still on hold or in review: what is owed is their final payment, paid
   * even below the minimum
   */
  finalPayment: boolean;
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
  const rules = rulesFor(context, partner.id);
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

  // Reversed after it was paid by a payout that still stands
  const [clawback] = await tx
    .select({
      cents: sql<string>`coalesce(sum(${commissionTable.amount}), 0)`,
    })
    .from(commissionTable)
    .innerJoin(payoutTable, eq(payoutTable.id, commissionTable.payoutId))
    .where(
      and(
        eq(commissionTable.partnerId, partner.id),
        eq(commissionTable.status, "reversed"),
        isNotNull(commissionTable.paidAt),
        isNull(payoutTable.voidedAt),
      ),
    );

  const statement = buildStatement(
    input.filter((c) => !excluded.has(c.id)),
    {
      fixedRate: rules ? rules.current.fixedRate : 0,
      ...(rules ? { ruleOn: rules.ruleOn } : {}),
      frozenRates,
      floorSalesCents: levelSalesCents ?? partner.levelSalesCents,
    },
    payouts.map((p) => toCents(p.amount)),
    {
      holdDays: context.program.holdDays,
      minimumPayoutCents: context.program.minimumPayoutCents,
      levels: rules?.current.levels ?? [],
    },
    asOf,
  );

  // A removed partner is never asked to repay: a negative balance is written off
  const writtenOffCents =
    partner.status === "removed" ? Math.max(0, -statement.owedCents) : 0;
  const owedCents = statement.owedCents + writtenOffCents;

  // Once an ended partner's last hold clears, the rest is paid even below the minimum
  const ended =
    partner.status === "removed" ||
    (partner.endedOn !== null && partner.endedOn < asOf);
  const finalPayment =
    ended &&
    owedCents > 0 &&
    statement.pending.length === 0 &&
    statement.review.length === 0;

  const summary: PartnerStatement = {
    partnerId: partner.id,
    partnerName: partner.name,
    lifetimeSales: fromCents(statement.lifetimeSalesCents),
    levelSales: fromCents(statement.levelSalesCents),
    currentRate: rateText(statement.currentRate),
    earned: fromCents(statement.earnedCents),
    paid: fromCents(statement.paidCents),
    owed: fromCents(owedCents),
    clawedBack: fromCents(toCents(clawback?.cents ?? 0)),
    writtenOff: fromCents(writtenOffCents),
    payNow: statement.payNow || finalPayment,
    finalPayment,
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

  return { summary, owedCents, finalPayment };
};

/**
 * Every partner's statement in a program as of a day (the workspace's today
 * when omitted), by partner name. Reads only, so it needs no lock
 */
export const partnerStatements = async (
  db: ChannelDb,
  organizationId: string,
  programId: string,
  asOf?: string | null,
): Promise<PartnerStatement[]> => {
  const day = await parseDay(db, organizationId, asOf, "statement date");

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

/** Money for a message, e.g. $6.20 */
const money = (cents: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
    cents / 100,
  );

/** An amount in dollars and cents above 0, in cents; null when none is given */
const parseAmount = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined || value === "") return null;

  const cents = /^\d{1,10}(\.\d{1,2})?$/.test(value.trim())
    ? toCents(value.trim())
    : 0;
  if (cents <= 0)
    throw new PartnerLedgerError(
      "Enter the amount in dollars and cents, above 0",
      "INVALID_AMOUNT",
    );

  return cents;
};

const trimmed = (value: string | null | undefined) => value?.trim() || null;

/** The workspace a partner, payout or commission belongs to, or null when there is none */
export const recordOrganization = async (
  db: ChannelDb,
  kind: "partner" | "payout" | "commission",
  id: string,
): Promise<string | null> => {
  const table = {
    partner: partnerTable,
    payout: payoutTable,
    commission: commissionTable,
  }[kind];
  const [row] = await db
    .select({ organizationId: table.organizationId })
    .from(table)
    .where(eq(table.id, id));

  return row?.organizationId ?? null;
};

/**
 * The lines of a payment's statement from its commissions as they stand: the
 * commissions it paid, and the paid commissions reversed (refunds,
 * chargebacks) after the partner's previous payment and by the time this one
 * was recorded, which its amount nets. Each reversal falls between exactly
 * one pair of payments, so it is taken off one statement only, and covered
 * less taken off is what the payment sent. Kept on the payout when it is
 * recorded; built again only for a payment recorded before that
 */
export const statementLinesOf = async (
  db: Pick<ChannelDb, "execute">,
  payoutId: string,
): Promise<PayoutStatementLines> => {
  const rowsOf = async (query: ReturnType<typeof sql>) =>
    (await db.execute(query)).rows as Record<string, unknown>[];

  const orders = await rowsOf(
    sql`SELECT c.id, v.occurred_on::text AS occurred_on, v.external_order_id, v.channel, v.base_amount, c.rate, c.amount
          FROM commission c JOIN conversion v ON v.id = c.conversion_id
         WHERE c.payout_id = ${payoutId} AND c.status = 'paid'
         ORDER BY v.occurred_on, v.external_order_id`,
  );
  const clawbacks = await rowsOf(
    sql`WITH this AS (SELECT id, partner_id, created_at FROM payout WHERE id = ${payoutId})
        SELECT c.id, v.occurred_on::text AS occurred_on, v.external_order_id, v.channel, c.amount, c.reversal_reason
          FROM this, commission c
          JOIN conversion v ON v.id = c.conversion_id
          JOIN payout earlier ON earlier.id = c.payout_id
         WHERE c.partner_id = this.partner_id
           AND c.status = 'reversed'
           AND earlier.voided_at IS NULL
           AND earlier.id <> this.id
           AND c.reversed_at <= this.created_at
           AND c.reversed_at > coalesce(
             (SELECT max(p.created_at) FROM payout p
               WHERE p.partner_id = this.partner_id
                 AND p.voided_at IS NULL AND p.id <> this.id
                 AND p.created_at < this.created_at),
             '-infinity')
         ORDER BY v.occurred_on, v.external_order_id`,
  );

  return {
    orders: orders.map((o) => ({
      commissionId: String(o.id),
      occurredOn: String(o.occurred_on),
      orderNumber: String(o.external_order_id),
      channel: o.channel as SaleChannel,
      saleCents: toCents(String(o.base_amount)),
      rate: Number(o.rate),
      commissionCents: toCents(String(o.amount)),
    })),
    clawbacks: clawbacks.map((c) => ({
      commissionId: String(c.id),
      occurredOn: String(c.occurred_on),
      orderNumber: String(c.external_order_id),
      channel: c.channel as SaleChannel,
      commissionCents: toCents(String(c.amount)),
      reason:
        c.reversal_reason === "chargeback" || c.reversal_reason === "refund"
          ? c.reversal_reason
          : "other",
    })),
  };
};

interface RecordPayoutInput {
  partnerId: string;
  /** YYYY-MM-DD; the workspace's today (in its time zone) when omitted */
  paidOn?: string | null;
  /** How it was paid; the partner's payout method when omitted */
  method?: string | null;
  reference?: string | null;
  note?: string | null;
  /** Dollars and cents; the whole amount owed when omitted */
  amount?: string | null;
  /** Their recent posts say they earn from their code */
  disclosureChecked: boolean;
  /** User id of whoever records it */
  recordedBy: string | null;
}

/**
 * Record a payment made to a partner outside Mantle. Refused until they have
 * signed the partner agreement, their tax form is received and their
 * disclosure is checked, and when nothing is
 * owed. Without an amount it pays the whole amount owed, which must reach the
 * program's minimum (a smaller balance carries over) unless it is an ended
 * partner's final payment; an amount entered by hand may be smaller (below
 * the minimum too), never more than owed, and must pay whole commissions:
 * approved commissions on counted sales are marked paid, oldest first, while
 * they fit in this payout plus any earlier payment not yet matched to a
 * commission (one whose commission was reversed after it was paid, by a
 * refund or a chargeback), so an amount that would leave part of one unpaid
 * is refused with the whole amounts around it. The statement's lines are
 * kept on the payout as they stand now (statementLinesOf), so the partner's
 * statement never changes after it is recorded
 */
export const recordPayout = async (
  db: ChannelDb,
  organizationId: string,
  input: RecordPayoutInput,
): Promise<{ payoutId: string; events: CommissionEvent[] }> => {
  const paidOn = await parseDay(
    db,
    organizationId,
    input.paidOn,
    "payment date",
  );
  const entered = parseAmount(input.amount);

  return withPartnersLock(db, organizationId, async (tx) => {
    const [partner] = await tx
      .select()
      .from(partnerTable)
      .where(
        and(
          eq(partnerTable.id, input.partnerId),
          eq(partnerTable.organizationId, organizationId),
        ),
      );
    if (!partner)
      throw new PartnerLedgerError("Partner not found", "NOT_FOUND");

    if (!partner.agreementSignedOn)
      throw new PartnerLedgerError(
        "Record when they signed the partner agreement before paying",
        "AGREEMENT_UNSIGNED",
      );
    if (partner.taxFormStatus !== "received")
      throw new PartnerLedgerError(
        "Record their W-9 before paying",
        "TAX_FORM_MISSING",
      );
    if (!input.disclosureChecked)
      throw new PartnerLedgerError(
        "Confirm their recent posts say they earn from their code",
        "DISCLOSURE_UNCHECKED",
      );

    const context = await loadProgramContext(
      tx,
      organizationId,
      partner.programId,
    );
    const { currency, minimumPayoutCents } = context.program;
    const member = context.partners.find((p) => p.id === partner.id);
    if (!member) throw new PartnerLedgerError("Partner not found", "NOT_FOUND");

    const { owedCents, finalPayment } = await statementFor(
      tx,
      context,
      member,
      paidOn,
    );

    if (owedCents <= 0)
      throw new PartnerLedgerError(
        `Nothing is owed to ${member.name || "this partner"} right now`,
        "NOTHING_OWED",
      );
    if (entered === null && owedCents < minimumPayoutCents && !finalPayment)
      throw new PartnerLedgerError(
        `Owed ${money(owedCents, currency)} is below the ${money(minimumPayoutCents, currency)} minimum; it carries over`,
        "BELOW_MINIMUM",
      );
    if (entered !== null && entered > owedCents)
      throw new PartnerLedgerError(
        `This is more than the ${money(owedCents, currency)} owed`,
        "INVALID_AMOUNT",
      );

    // Earlier payments not matched to a paid commission count toward this one
    const [matched] = await tx
      .select({
        paid: sql<string>`coalesce((select sum(${payoutTable.amount}) from ${payoutTable} where ${payoutTable.partnerId} = ${partner.id} and ${payoutTable.voidedAt} is null), 0)`,
        allocated: sql<string>`coalesce((select sum(${commissionTable.amount}) from ${commissionTable} where ${commissionTable.partnerId} = ${partner.id} and ${commissionTable.status} = 'paid'), 0)`,
      })
      .from(partnerTable)
      .where(eq(partnerTable.id, partner.id));
    const creditCents = Math.max(
      0,
      toCents(matched?.paid ?? 0) - toCents(matched?.allocated ?? 0),
    );

    const approved = await tx
      .select({ id: commissionTable.id, amount: commissionTable.amount })
      .from(commissionTable)
      .innerJoin(
        conversionTable,
        eq(conversionTable.id, commissionTable.conversionId),
      )
      .where(
        and(
          eq(commissionTable.partnerId, partner.id),
          eq(commissionTable.status, "approved"),
          // What the statement counts as earned, so the two agree
          eq(conversionTable.state, "counted"),
        ),
      )
      .orderBy(
        asc(conversionTable.occurredOn),
        asc(conversionTable.externalOrderId),
      );

    // An amount typed in must pay whole commissions, oldest first, or its
    // statement would list less than it says was sent
    if (entered !== null && entered !== owedCents) {
      const whole: number[] = [];
      let coveredCents = 0;
      for (const commission of approved) {
        coveredCents += toCents(commission.amount);
        if (coveredCents - creditCents > 0)
          whole.push(coveredCents - creditCents);
      }
      whole.push(owedCents);

      if (!whole.includes(entered)) {
        const below = whole.filter((cents) => cents < entered);
        const above = whole.filter((cents) => cents > entered);
        const choices = [
          below.length ? Math.max(...below) : null,
          above.length ? Math.min(...above) : null,
        ].filter((cents): cents is number => cents !== null);

        throw new PartnerLedgerError(
          `Pay ${choices.map((cents) => money(cents, currency)).join(" or ")} so every commission is paid whole`,
          "SPLITS_COMMISSION",
        );
      }
    }

    const amountCents = entered ?? owedCents;
    let funds = amountCents + creditCents;

    const [payout] = await tx
      .insert(payoutTable)
      .values({
        organizationId,
        partnerId: partner.id,
        amount: fromCents(amountCents),
        currency,
        paidOn,
        method: trimmed(input.method) ?? partner.payoutMethod,
        reference: trimmed(input.reference),
        note: trimmed(input.note),
        recordedBy: input.recordedBy,
        origin: "mantle",
        // Once the lock is held, not when the transaction began: a reversal
        // committed while this waited is in what it pays, so its statement
        // (statementLinesOf) lists it here and never again on the next one
        createdAt: now(),
        disclosureChecked: true,
      })
      .returning({ id: payoutTable.id });
    if (!payout) throw new Error("payout insert returned no row");

    const fits: string[] = [];
    for (const commission of approved) {
      const cents = toCents(commission.amount);
      if (cents > funds) break;
      funds -= cents;
      fits.push(commission.id);
    }

    const paidAt = now();
    const paid = fits.length
      ? await tx
          .update(commissionTable)
          .set({
            status: "paid",
            payoutId: payout.id,
            paidAt,
            updatedAt: paidAt,
          })
          .where(
            and(
              inArray(commissionTable.id, fits),
              eq(commissionTable.status, "approved"),
            ),
          )
          .returning()
      : [];
    const order = new Map(fits.map((id, index) => [id, index]));
    paid.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

    // Kept as it stands now, so a later refund never changes what it says
    await tx
      .update(payoutTable)
      .set({ statementLines: await statementLinesOf(tx, payout.id) })
      .where(eq(payoutTable.id, payout.id));

    return {
      payoutId: payout.id,
      events: paid.map((row) => commissionEvent("mantle.commission.paid", row)),
    };
  });
};

/**
 * Void a payout recorded by mistake: it no longer counts, and the
 * commissions it paid return to approved. Voiding again changes nothing
 */
export const voidPayout = (
  db: ChannelDb,
  organizationId: string,
  input: { payoutId: string; reason?: string | null },
): Promise<CommissionEvent[]> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const voidedAt = now();
    const [voided] = await tx
      .update(payoutTable)
      .set({
        voidedAt,
        voidReason: trimmed(input.reason),
        updatedAt: voidedAt,
      })
      .where(
        and(
          eq(payoutTable.id, input.payoutId),
          eq(payoutTable.organizationId, organizationId),
          isNull(payoutTable.voidedAt),
        ),
      )
      .returning({ id: payoutTable.id });

    if (!voided) {
      const [existing] = await tx
        .select({ id: payoutTable.id })
        .from(payoutTable)
        .where(
          and(
            eq(payoutTable.id, input.payoutId),
            eq(payoutTable.organizationId, organizationId),
          ),
        );
      if (!existing)
        throw new PartnerLedgerError("Payout not found", "NOT_FOUND");

      return [];
    }

    const returned = await tx
      .update(commissionTable)
      .set({
        status: "approved",
        payoutId: null,
        paidAt: null,
        updatedAt: voidedAt,
      })
      .where(
        and(
          eq(commissionTable.payoutId, voided.id),
          eq(commissionTable.status, "paid"),
        ),
      )
      .returning();

    // Commissions it paid that were reversed since were never really paid
    await tx
      .update(commissionTable)
      .set({ payoutId: null, paidAt: null, updatedAt: voidedAt })
      .where(
        and(
          eq(commissionTable.payoutId, voided.id),
          eq(commissionTable.status, "reversed"),
        ),
      );

    return returned.map((row) =>
      commissionEvent("mantle.commission.approved", row),
    );
  });

interface ReverseInput {
  commissionId: string;
  reason: "fraud" | "other";
  note?: string | null;
  /** User id of whoever reverses it */
  decidedBy: string | null;
}

/**
 * Reverse a commission by hand (fraud or another reason), pending, approved
 * or paid. Its conversion stops counting (excluded, recording who decided),
 * and the partner's pending commissions are re-rated; the level reached is
 * kept. Reversing a paid commission lowers what is owed, below zero if need
 * be, and the next payout nets it. Reversing again changes nothing
 */
export const reverseCommissionByHand = (
  db: ChannelDb,
  organizationId: string,
  input: ReverseInput,
): Promise<CommissionEvent[]> =>
  withPartnersLock(db, organizationId, async (tx) => {
    if (input.reason !== "fraud" && input.reason !== "other")
      throw new PartnerLedgerError(
        "Choose fraud or other as the reason",
        "INVALID_REASON",
      );

    const [row] = await tx
      .select({ commission: commissionTable, conversion: conversionTable })
      .from(commissionTable)
      .innerJoin(
        conversionTable,
        eq(conversionTable.id, commissionTable.conversionId),
      )
      .where(
        and(
          eq(commissionTable.id, input.commissionId),
          eq(commissionTable.organizationId, organizationId),
        ),
      );

    if (!row) throw new PartnerLedgerError("Commission not found", "NOT_FOUND");
    if (row.commission.status === "reversed") return [];

    const decidedAt = now();
    const note = trimmed(input.note);
    const [reversed] = await tx
      .update(commissionTable)
      .set({
        status: "reversed",
        reversalReason: input.reason,
        reversedAt: decidedAt,
        note: note ?? row.commission.note,
        updatedAt: decidedAt,
      })
      .where(
        and(
          eq(commissionTable.id, row.commission.id),
          inArray(commissionTable.status, ["pending", "approved", "paid"]),
        ),
      )
      .returning();
    if (!reversed) return [];

    await tx
      .update(conversionTable)
      .set({
        state: "excluded",
        decidedBy: input.decidedBy,
        decidedAt,
        note: note ?? row.conversion.note,
        updatedAt: decidedAt,
      })
      .where(eq(conversionTable.id, row.conversion.id));

    const context = await loadProgramContext(
      tx,
      organizationId,
      row.conversion.programId,
    );

    return [
      commissionEvent("mantle.commission.reversed", reversed),
      ...(await reratePartner(tx, context, row.conversion.partnerId)),
    ];
  });
