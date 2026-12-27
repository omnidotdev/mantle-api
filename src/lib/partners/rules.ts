/**
 * Commission rule changes. A rule is never edited in place: a change is a new
 * rule with the first sale date it applies to, so orders made before it keep
 * the terms they were made under, as the partner agreement promises. A
 * change still scheduled can be replaced or cancelled. Each runs under the
 * workspace's partner lock (./store) and re-rates the partners it touches.
 * Callers check who may run them
 */

import { and, eq, gt, gte, inArray, isNull, or } from "drizzle-orm";

import {
  commissionRuleTable,
  conversionTable,
  partnerTable,
} from "lib/db/schema";
import {
  PartnerLedgerError,
  loadProgramContext,
  rateText,
  reratePartner,
  ruleEffectiveOnSql,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type { Level } from "./engine";
import type { CommissionEvent, LedgerTx } from "./store";

/** Days of notice the partner agreement gives before a change takes effect */
const RULE_CHANGE_NOTICE_DAYS = 30;

const DAY_MS = 86_400_000;

const addDays = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

export interface SetRuleInput {
  organizationId: string;
  programId: string;
  /** A partner's own rule; the program's default when null */
  partnerId?: string | null;
  /** Fixed rate as a fraction, e.g. "0.15" */
  rate?: string | number | null;
  /** Rates by approved sales in dollars, starting at 0 */
  levels?: Level[] | null;
  /** A partner's rule only: back to the program's default from `effectiveOn` */
  followDefault?: boolean | null;
  /**
   * First sale date the rule applies to (YYYY-MM-DD). Today for a scope's
   * first rule, else the agreement's notice from today
   */
  effectiveOn?: string | null;
}

const parseDay = (value: string): string => {
  const day = value.trim();
  const time = Date.parse(`${day}T00:00:00Z`);
  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    !Number.isNaN(time) &&
    new Date(time).toISOString().startsWith(day);

  if (!valid)
    throw new PartnerLedgerError(
      "Enter the day the change takes effect as a date, e.g. 2027-01-15",
      "INVALID_DATE",
    );

  return day;
};

const invalidRule = (message: string) =>
  new PartnerLedgerError(message, "INVALID_COMMISSION_RULE");

/** The rule's terms as columns, checked */
const termsOf = (
  input: SetRuleInput,
): { rate: string | null; levels: Level[] | null } => {
  const hasRate = input.rate !== null && input.rate !== undefined;
  const hasLevels = input.levels !== null && input.levels !== undefined;
  const followDefault = !!input.followDefault;

  if (Number(hasRate) + Number(hasLevels) + Number(followDefault) !== 1)
    throw invalidRule(
      "Give either a fixed rate or levels, or return the partner to the program's default",
    );
  if (followDefault && !input.partnerId)
    throw invalidRule("Only a partner's own rule can return to the default");
  if (followDefault) return { rate: null, levels: null };

  if (hasRate) {
    const rate = Number(input.rate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1)
      throw invalidRule("The rate must be above 0% and at most 100%");
    return { rate: rateText(rate), levels: null };
  }

  const levels = [...(input.levels ?? [])]
    .map((l) => ({ from: Number(l.from), rate: Number(l.rate) }))
    .sort((a, b) => a.from - b.from);
  const valid =
    levels[0]?.from === 0 &&
    levels.every(
      (l) =>
        Number.isFinite(l.from) &&
        l.from >= 0 &&
        Number.isFinite(l.rate) &&
        l.rate > 0 &&
        l.rate <= 1,
    ) &&
    new Set(levels.map((l) => l.from)).size === levels.length;
  if (!valid)
    throw invalidRule(
      "Levels must start at 0, each at a different amount, and each rate must be above 0% and at most 100%",
    );

  return { rate: null, levels };
};

/** The scope's rows: a partner's own rules, or the program's default ones */
const scopeOf = (programId: string, partnerId: string | null) =>
  and(
    eq(commissionRuleTable.programId, programId),
    partnerId
      ? eq(commissionRuleTable.partnerId, partnerId)
      : isNull(commissionRuleTable.partnerId),
  );

/** The partners a scope's rules apply to */
const partnersOf = (
  context: Awaited<ReturnType<typeof loadProgramContext>>,
  partnerId: string | null,
) => (partnerId ? [partnerId] : context.partners.map((p) => p.id));

/**
 * Set a program's default rule or a partner's own rule from a day on. A
 * change may take effect any later day; today or an earlier day only while no
 * sale it would cover exists yet, since sales made before a change keep their
 * terms (a sale made earlier today was made under the rule in force then).
 * Any change still scheduled in the same scope is replaced. Re-rates the
 * pending commissions of the partners it applies to (only sales on or after
 * the day change). Returns the new rule's id
 */
export const setCommissionRule = (
  db: ChannelDb,
  input: SetRuleInput,
): Promise<{ ruleId: string; events: CommissionEvent[] }> => {
  const terms = termsOf(input);
  const partnerId = input.partnerId ?? null;

  return withPartnersLock(db, input.organizationId, async (tx) => {
    const context = await loadProgramContext(
      tx,
      input.organizationId,
      input.programId,
    );

    if (partnerId) {
      const [partner] = await tx
        .select({ id: partnerTable.id })
        .from(partnerTable)
        .where(
          and(
            eq(partnerTable.id, partnerId),
            eq(partnerTable.programId, input.programId),
            eq(partnerTable.organizationId, input.organizationId),
          ),
        );
      if (!partner)
        throw new PartnerLedgerError("Partner not found", "NOT_FOUND");
    }

    const [existing] = await tx
      .select({ id: commissionRuleTable.id })
      .from(commissionRuleTable)
      .where(scopeOf(input.programId, partnerId))
      .limit(1);
    // The workspace's day, in its time zone
    const day = context.today;
    const effectiveOn = input.effectiveOn
      ? parseDay(input.effectiveOn)
      : existing
        ? addDays(day, RULE_CHANGE_NOTICE_DAYS)
        : day;

    // Today counts: a sale already made today keeps the rule it was rated under
    if (effectiveOn <= day) {
      const affected = partnersOf(context, partnerId);
      const [covered] = affected.length
        ? await tx
            .select({ id: conversionTable.id })
            .from(conversionTable)
            .where(
              and(
                eq(conversionTable.programId, input.programId),
                inArray(conversionTable.partnerId, affected),
                gte(conversionTable.occurredOn, effectiveOn),
              ),
            )
            .limit(1)
        : [];
      if (covered)
        throw new PartnerLedgerError(
          "Sales were already made on or after that day, and they keep the terms they were made under. Choose a later day",
          "RULE_CHANGE_BACKDATED",
        );
    }

    // Replace what is still scheduled, and any rule from the same day or later
    await tx
      .delete(commissionRuleTable)
      .where(
        and(
          scopeOf(input.programId, partnerId),
          or(gte(ruleEffectiveOnSql, effectiveOn), gt(ruleEffectiveOnSql, day)),
        ),
      );

    const [created] = await tx
      .insert(commissionRuleTable)
      .values({
        organizationId: input.organizationId,
        programId: input.programId,
        partnerId,
        rate: terms.rate,
        levels: terms.levels,
        effectiveOn,
      })
      .returning({ id: commissionRuleTable.id });
    if (!created) throw new Error("commission rule insert returned no row");

    const events = await rerate(tx, input, partnerId);

    return { ruleId: created.id, events };
  });
};

/** Re-rate the partners a scope's rules apply to, with the rules as they now are */
const rerate = async (
  tx: LedgerTx,
  input: { organizationId: string; programId: string },
  partnerId: string | null,
): Promise<CommissionEvent[]> => {
  const context = await loadProgramContext(
    tx,
    input.organizationId,
    input.programId,
  );
  const events: CommissionEvent[] = [];

  for (const id of partnersOf(context, partnerId))
    events.push(...(await reratePartner(tx, context, id)));

  return events;
};

/**
 * Cancel the changes still scheduled (taking effect after today) for a
 * program's default rule or a partner's own rule. Cancelling again changes
 * nothing. Returns how many were cancelled
 */
export const cancelCommissionRuleChange = (
  db: ChannelDb,
  input: {
    organizationId: string;
    programId: string;
    partnerId?: string | null;
  },
): Promise<{ cancelledCount: number; events: CommissionEvent[] }> => {
  const partnerId = input.partnerId ?? null;

  return withPartnersLock(db, input.organizationId, async (tx) => {
    // Refuses a program outside the workspace
    const context = await loadProgramContext(
      tx,
      input.organizationId,
      input.programId,
    );

    const cancelled = await tx
      .delete(commissionRuleTable)
      .where(
        and(
          eq(commissionRuleTable.organizationId, input.organizationId),
          scopeOf(input.programId, partnerId),
          gt(ruleEffectiveOnSql, context.today),
        ),
      )
      .returning({ id: commissionRuleTable.id });

    const events = cancelled.length ? await rerate(tx, input, partnerId) : [];

    return { cancelledCount: cancelled.length, events };
  });
};
