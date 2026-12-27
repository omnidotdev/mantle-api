import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { setModule } from "lib/modules";
import { importEtsyOrders } from "lib/partners/ledger";
import {
  approveCommissions,
  partnerStatements,
  recordPayout,
} from "lib/partners/payouts";
import { form1099ThresholdCents } from "lib/partners/taxForms";
import { events } from "lib/providers";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";
import type { Mock } from "bun:test";
import type { CheckOrders, OrderState } from "lib/partners/orderChecks";

/**
 * What the partner agreement promises, kept by the ledger: rate changes
 * apply only to orders made after they take effect, an ended partner's last
 * balance is paid even below the minimum, refunds are caught before
 * approval, and a pause holds the commissions on sales from its first day on
 */

const ORG = "org-partner-terms";
const owner = { id: "user-terms-owner", name: "Owner" };
const member = { id: "user-terms-member", name: "Member" };

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

type Row = { date: string; id: string; value: number };

const csv = (rows: Row[]) =>
  [
    HEADER,
    ...rows.map((r) => {
      const total = r.value.toFixed(2);
      return `${r.date},${r.id},buyer-${r.id},JANE10,USD,${total},0.00,${total},`;
    }),
  ].join("\n");

const DAY_MS = 86_400_000;

const isoDay = (offsetDays = 0) =>
  new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);

/** An ISO day as Etsy's export writes it, e.g. 12/17/26 */
const etsyDay = (iso: string) =>
  `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(2, 4)}`;

const code = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

describe("partner agreement terms", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);
  let emit: Mock<typeof events.emit>;

  beforeEach(() => {
    emit = spyOn(events, "emit").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    emit.mockRestore();
  });

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** Partners on, a program with a 10% default rule from 2026-10-01, and Jane (JANE10) */
  const seed = async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.10, '2026-10-01')",
      [ORG, programId],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name) values ($1, 'Jane', 'Doe') returning id",
      [ORG],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status, agreement_signed_on) values ($1, $2, $3, '2026-10-01', 'received', '2026-10-01') returning id",
      [ORG, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10')",
      [ORG, partnerId],
    );

    return { programId, partnerId };
  };

  const importRows = (programId: string, rows: Row[]) =>
    importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [csv(rows)],
      dryRun: false,
    });

  /** A check that reports these states, every other order fine */
  const checker =
    (states: Record<string, OrderState>): CheckOrders =>
    async (_db, _org, ids) =>
      new Map(ids.map((id) => [id, states[id] ?? "ok"]));

  const approve = (
    programId: string,
    asOf: string,
    check: CheckOrders = checker({}),
  ) => approveCommissions(ctx.db, { organizationId: ORG, programId, asOf }, check);

  const ledger = async () =>
    (
      await ctx.pool.query<{
        id: string;
        state: string;
        review_reason: string | null;
        status: string;
        rate: string;
        amount: string;
        reversal_reason: string | null;
      }>(
        `select v.external_order_id as id, v.state, v.review_reason, c.status, c.rate, c.amount, c.reversal_reason
           from conversion v join commission c on c.conversion_id = v.id
          where v.organization_id = $1
          order by v.external_order_id, c.created_at`,
        [ORG],
      )
    ).rows;

  const SET_RULE = /* GraphQL */ `
    mutation ($input: SetCommissionRuleInput!) {
      setCommissionRule(input: $input) {
        commissionRule { rowId rate levels effectiveOn partnerId }
      }
    }
  `;

  const CANCEL = /* GraphQL */ `
    mutation ($input: CancelCommissionRuleChangeInput!) {
      cancelCommissionRuleChange(input: $input) { cancelledCount }
    }
  `;

  describe("rate history", () => {
    test("an order before a rate change keeps the old rate, one after gets the new rate", async () => {
      const { programId } = await seed();
      await ctx.pool.query(
        "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.15, '2026-11-10')",
        [ORG, programId],
      );

      await importRows(programId, [
        { date: "11/05/26", id: "before", value: 100 },
        { date: "11/10/26", id: "on", value: 100 },
        { date: "11/12/26", id: "after", value: 100 },
      ]);
      expect((await ledger()).map((r) => [r.id, r.status, r.rate])).toEqual([
        ["after", "pending", "0.1500"],
        ["before", "pending", "0.1000"],
        ["on", "pending", "0.1500"],
      ]);

      await approve(programId, "2027-01-05");
      expect((await ledger()).map((r) => [r.id, r.status, r.amount])).toEqual([
        ["after", "approved", "15.00"],
        ["before", "approved", "10.00"],
        ["on", "approved", "15.00"],
      ]);
    });

    test("a change made in the app takes effect 30 days out by default, so today's orders keep the old rate", async () => {
      const { programId } = await seed();
      await importRows(programId, [
        { date: etsyDay(isoDay()), id: "today", value: 100 },
      ]);

      const changed = await asOwner().execute<{
        setCommissionRule: { commissionRule: { effectiveOn: string; rate: string } };
      }>(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2" },
      });
      expect(changed.errors).toBeUndefined();
      expect(changed.data?.setCommissionRule.commissionRule).toMatchObject({
        effectiveOn: isoDay(30),
        rate: "0.2000",
      });
      expect((await ledger()).map((r) => [r.id, r.rate])).toEqual([
        ["today", "0.1000"],
      ]);

      // The rate the partner's next order earns is still today's
      const [statement] = await partnerStatements(ctx.db, ORG, programId);
      expect(statement?.currentRate).toBe("0.1000");
    });

    test("a change cannot reach back over orders already made", async () => {
      const { programId } = await seed();
      await importRows(programId, [
        { date: etsyDay(isoDay(-3)), id: "recent", value: 100 },
      ]);

      const backdated = await asOwner().execute(SET_RULE, {
        input: {
          organizationId: ORG,
          programId,
          rate: "0.2",
          effectiveOn: isoDay(-5),
        },
      });
      expect(code(backdated)).toBe("RULE_CHANGE_BACKDATED");

      // Starting today is fine: only orders from today on earn it
      const fromToday = await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2", effectiveOn: isoDay() },
      });
      expect(fromToday.errors).toBeUndefined();
      expect((await ledger()).map((r) => r.rate)).toEqual(["0.1000"]);
    });

    test("a change from today is refused once a sale was made today, and that sale keeps today's rule", async () => {
      const { programId } = await seed();
      // Today's rule, the one today's sale is rated under
      await ctx.pool.query(
        "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.15, $3)",
        [ORG, programId, isoDay()],
      );
      await importRows(programId, [
        { date: etsyDay(isoDay()), id: "today", value: 100 },
      ]);
      expect((await ledger()).map((r) => [r.id, r.rate])).toEqual([
        ["today", "0.1500"],
      ]);

      const sameDay = await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2", effectiveOn: isoDay() },
      });
      expect(code(sameDay)).toBe("RULE_CHANGE_BACKDATED");
      expect(sameDay.errors?.[0]?.message).toBe(
        "Sales were already made on or after that day, and they keep the terms they were made under. Choose a later day",
      );

      expect((await ledger()).map((r) => [r.id, r.rate, r.amount])).toEqual([
        ["today", "0.1500", "15.00"],
      ]);
      const rules = await ctx.pool.query(
        "select rate, effective_on::text from commission_rule where organization_id = $1 order by effective_on",
        [ORG],
      );
      expect(rules.rows).toEqual([
        { rate: "0.1000", effective_on: "2026-10-01" },
        { rate: "0.1500", effective_on: isoDay() },
      ]);

      // Tomorrow is fine: today's sale is not covered
      const tomorrow = await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2", effectiveOn: isoDay(1) },
      });
      expect(tomorrow.errors).toBeUndefined();
      expect((await ledger()).map((r) => r.rate)).toEqual(["0.1500"]);
    });

    test("a change from today works while no sale was made today", async () => {
      const { programId } = await seed();
      await importRows(programId, [
        { date: etsyDay(isoDay(-1)), id: "yesterday", value: 100 },
      ]);

      const sameDay = await asOwner().execute<{
        setCommissionRule: { commissionRule: { effectiveOn: string; rate: string } };
      }>(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2", effectiveOn: isoDay() },
      });
      expect(sameDay.errors).toBeUndefined();
      expect(sameDay.data?.setCommissionRule.commissionRule).toMatchObject({
        effectiveOn: isoDay(),
        rate: "0.2000",
      });
      expect((await ledger()).map((r) => [r.id, r.rate])).toEqual([
        ["yesterday", "0.1000"],
      ]);
    });

    test("a program's first rule takes effect today", async () => {
      await setModule(ctx.db, ORG, "partners", true);
      const programId = await one(
        "insert into partner_program (organization_id, name) values ($1, 'Fresh') returning id",
        [ORG],
      );

      const first = await asOwner().execute<{
        setCommissionRule: { commissionRule: { effectiveOn: string; rate: string } };
      }>(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.1" },
      });
      expect(first.errors).toBeUndefined();
      expect(first.data?.setCommissionRule.commissionRule).toMatchObject({
        effectiveOn: isoDay(),
        rate: "0.1000",
      });
    });

    test("a scheduled change is replaced by a newer one and can be cancelled", async () => {
      const { programId, partnerId } = await seed();
      const rules = async () =>
        (
          await ctx.pool.query(
            "select partner_id, rate, levels, effective_on::text from commission_rule where organization_id = $1 order by partner_id nulls first, effective_on",
            [ORG],
          )
        ).rows;

      await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2", effectiveOn: isoDay(30) },
      });
      await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.12", effectiveOn: isoDay(40) },
      });
      expect((await rules()).map((r) => [r.rate, r.effective_on])).toEqual([
        ["0.1000", "2026-10-01"],
        ["0.1200", isoDay(40)],
      ]);

      // A partner's own deal from a day on, then back to the default
      const custom = await asOwner().execute(SET_RULE, {
        input: {
          organizationId: ORG,
          programId,
          partnerId,
          levels: [
            { from: "0", rate: "0.1" },
            { from: "500", rate: "0.2" },
          ],
          effectiveOn: isoDay(),
        },
      });
      expect(custom.errors).toBeUndefined();
      const back = await asOwner().execute(SET_RULE, {
        input: {
          organizationId: ORG,
          programId,
          partnerId,
          followDefault: true,
          effectiveOn: isoDay(30),
        },
      });
      expect(back.errors).toBeUndefined();
      expect(
        (await rules()).filter((r) => r.partner_id).map((r) => [r.rate, r.levels === null]),
      ).toEqual([
        [null, false],
        [null, true],
      ]);

      const cancelled = await asOwner().execute<{
        cancelCommissionRuleChange: { cancelledCount: number };
      }>(CANCEL, { input: { organizationId: ORG, programId } });
      expect(cancelled.data?.cancelCommissionRuleChange.cancelledCount).toBe(1);
      expect((await rules()).filter((r) => !r.partner_id)).toHaveLength(1);

      const again = await asOwner().execute<{
        cancelCommissionRuleChange: { cancelledCount: number };
      }>(CANCEL, { input: { organizationId: ORG, programId } });
      expect(again.data?.cancelCommissionRuleChange.cancelledCount).toBe(0);
    });

    test("rules are checked, changed only by owners and admins, and never through the generated CRUD", async () => {
      const { programId } = await seed();

      const both = await asOwner().execute(SET_RULE, {
        input: {
          organizationId: ORG,
          programId,
          rate: "0.1",
          levels: [{ from: "0", rate: "0.1" }],
        },
      });
      expect(code(both)).toBe("INVALID_COMMISSION_RULE");

      const tooHigh = await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "1.5" },
      });
      expect(code(tooHigh)).toBe("INVALID_COMMISSION_RULE");

      const defaultFollows = await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, followDefault: true },
      });
      expect(code(defaultFollows)).toBe("INVALID_COMMISSION_RULE");

      const byMember = await asMember().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2" },
      });
      expect(byMember.errors?.[0]?.message).toContain("owners and admins");

      await setModule(ctx.db, ORG, "partners", false);
      const off = await asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, rate: "0.2" },
      });
      expect(code(off)).toBe("MODULE_DISABLED");

      const generated = await asOwner().execute(/* GraphQL */ `
        mutation { updateCommissionRule(input: { rowId: "00000000-0000-0000-0000-000000000000", patch: { rate: "0.3" } }) { clientMutationId } }
      `);
      expect(generated.errors).toBeDefined();
    });
  });

  describe("final payment", () => {
    /** One approved $100 order at 10%: $10 owed, below the $25 minimum */
    const owe = async (programId: string) => {
      await importRows(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
      await approve(programId, "2026-12-05");
    };

    const pay = (partnerId: string) =>
      recordPayout(ctx.db, ORG, {
        partnerId,
        paidOn: "2027-01-05",
        disclosureChecked: true,
        recordedBy: null,
      });

    test("an ended partner's balance below the minimum is paid once nothing is on hold", async () => {
      const { programId, partnerId } = await seed();
      await owe(programId);
      await importRows(programId, [{ date: "11/28/26", id: "b", value: 50 }]);

      // Still a partner: the balance carries over
      await expect(pay(partnerId)).rejects.toMatchObject({ code: "BELOW_MINIMUM" });

      // Ended, but an order is still on hold: wait for it
      await ctx.pool.query(
        "update partner set status = 'removed', ended_on = '2026-11-30' where id = $1",
        [partnerId],
      );
      const [held] = await partnerStatements(ctx.db, ORG, programId, "2026-12-20");
      expect(held).toMatchObject({ finalPayment: false, payNow: false });
      await expect(pay(partnerId)).rejects.toMatchObject({ code: "BELOW_MINIMUM" });

      // The last hold cleared: the rest is the final payment
      await approve(programId, "2027-01-05");
      const [final] = await partnerStatements(ctx.db, ORG, programId, "2027-01-05");
      expect(final).toMatchObject({
        owed: "15.00",
        finalPayment: true,
        payNow: true,
      });
      const { payoutId } = await pay(partnerId);
      const { rows } = await ctx.pool.query(
        "select amount from payout where id = $1",
        [payoutId],
      );
      expect(rows[0]?.amount).toBe("15.00");
    });

    test("a partner past their end date gets the final payment too", async () => {
      const { programId, partnerId } = await seed();
      await owe(programId);
      await ctx.pool.query(
        "update partner set ended_on = '2026-11-30' where id = $1",
        [partnerId],
      );

      const [statement] = await partnerStatements(ctx.db, ORG, programId, "2027-01-05");
      expect(statement).toMatchObject({ finalPayment: true, payNow: true });
      await expect(pay(partnerId)).resolves.toBeDefined();
    });
  });

  describe("checking orders before approval", () => {
    test("a cancelled or refunded order is reversed, a partly refunded one goes to review", async () => {
      const { programId } = await seed();
      await importRows(programId, [
        { date: "11/02/26", id: "fine", value: 100 },
        { date: "11/03/26", id: "cancelled", value: 100 },
        { date: "11/04/26", id: "refunded", value: 100 },
        { date: "11/05/26", id: "partial", value: 100 },
      ]);

      const { result } = await approve(
        programId,
        "2027-01-05",
        checker({
          cancelled: "cancelled",
          refunded: "refunded",
          partial: "partially_refunded",
        }),
      );
      expect(result.approvedCount).toBe(1);
      expect(
        (await ledger()).map((r) => [r.id, r.state, r.review_reason, r.status, r.reversal_reason]),
      ).toEqual([
        ["cancelled", "excluded", "cancelled", "reversed", "refund"],
        ["fine", "counted", null, "approved", null],
        ["partial", "review", "refunded", "reversed", "refund"],
        ["refunded", "excluded", "refunded", "reversed", "refund"],
      ]);
    });

    test("an order that could not be checked waits for the next run", async () => {
      const { programId } = await seed();
      await importRows(programId, [{ date: "11/02/26", id: "a", value: 100 }]);

      const unreachable: CheckOrders = async (_db, _org, ids) =>
        new Map(ids.map((id) => [id, "unverified" as const]));
      expect((await approve(programId, "2027-01-05", unreachable)).result.approvedCount).toBe(0);
      expect((await ledger()).map((r) => r.status)).toEqual(["pending"]);

      expect((await approve(programId, "2027-01-06")).result.approvedCount).toBe(1);
    });

    test("without Etsy connected, the order synced from Etsy decides", async () => {
      const { programId } = await seed();
      await importRows(programId, [
        { date: "11/02/26", id: "1001", value: 100 },
        { date: "11/03/26", id: "1002", value: 100 },
      ]);
      await ctx.pool.query(
        `insert into channel_order (organization_id, provider, external_id, status, placed_at, metadata)
         values ($1, 'etsy', '1002', 'cancelled', '2026-11-03', '{"etsyStatus": "Canceled"}')`,
        [ORG],
      );

      // The default check, against what Mantle synced
      await approveCommissions(ctx.db, {
        organizationId: ORG,
        programId,
        asOf: "2027-01-05",
      });
      expect((await ledger()).map((r) => [r.id, r.status])).toEqual([
        ["1001", "approved"],
        ["1002", "reversed"],
      ]);
    });
  });

  describe("pausing", () => {
    const pause = (partnerId: string, pausedOn: string | null = "2026-12-01") =>
      ctx.pool.query(
        "update partner set status = 'paused', paused_on = $2, pause_reason = 'A post did not disclose the partnership' where id = $1",
        [partnerId, pausedOn],
      );

    const resume = (partnerId: string) =>
      ctx.pool.query(
        "update partner set status = 'approved', paused_on = null, pause_reason = null where id = $1",
        [partnerId],
      );

    test("a pause holds only the commissions on sales from its first day on", async () => {
      const { programId, partnerId } = await seed();
      await importRows(programId, [
        { date: "11/02/26", id: "a", value: 100 },
        // On the pause's first day, recorded before the pause began
        { date: "12/01/26", id: "b", value: 100 },
      ]);
      await pause(partnerId);

      // Before the pause, and imported while paused: earns as usual
      await importRows(programId, [{ date: "11/20/26", id: "c", value: 50 }]);

      const first = await approve(programId, "2027-01-05");
      expect(first.result).toEqual({ approvedCount: 2, approvedAmount: "15.00" });
      expect((await ledger()).map((r) => [r.id, r.status])).toEqual([
        ["a", "approved"],
        ["b", "pending"],
        ["c", "approved"],
      ]);

      // The pause reason stays on the partner while it lasts
      const { rows } = await ctx.pool.query(
        "select status, paused_on::text, pause_reason from partner where id = $1",
        [partnerId],
      );
      expect(rows[0]).toEqual({
        status: "paused",
        paused_on: "2026-12-01",
        pause_reason: "A post did not disclose the partnership",
      });

      await resume(partnerId);
      const second = await approve(programId, "2027-01-05");
      expect(second.result.approvedCount).toBe(1);
      expect((await ledger()).map((r) => [r.id, r.status])).toEqual([
        ["a", "approved"],
        ["b", "approved"],
        ["c", "approved"],
      ]);
    });

    test("a sale during the pause waits for review and is never approved while paused", async () => {
      const { programId, partnerId } = await seed();
      await pause(partnerId);
      await importRows(programId, [
        { date: "11/02/26", id: "a", value: 100 },
        { date: "12/05/26", id: "b", value: 100 },
      ]);

      const { rows } = await ctx.pool.query(
        "select external_order_id as id, state, review_reason from conversion order by external_order_id",
      );
      expect(rows).toEqual([
        { id: "a", state: "counted", review_reason: null },
        { id: "b", state: "review", review_reason: "partner_paused" },
      ]);

      expect((await approve(programId, "2027-01-05")).result.approvedCount).toBe(1);
      expect((await ledger()).map((r) => [r.id, r.status])).toEqual([
        ["a", "approved"],
      ]);
    });

    test("without a first day of the pause, every commission is held", async () => {
      const { programId, partnerId } = await seed();
      await importRows(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
      await pause(partnerId, null);

      expect((await approve(programId, "2027-01-05")).result.approvedCount).toBe(0);
      expect((await ledger()).map((r) => r.status)).toEqual(["pending"]);

      await resume(partnerId);
      expect((await approve(programId, "2027-01-05")).result.approvedCount).toBe(1);
    });
  });

  test("the 1099-NEC threshold follows the payment year", () => {
    expect(form1099ThresholdCents(2024)).toBe(60_000);
    expect(form1099ThresholdCents(2025)).toBe(60_000);
    expect(form1099ThresholdCents(2026)).toBe(200_000);
    expect(form1099ThresholdCents(2027)).toBe(200_000);
  });
});
