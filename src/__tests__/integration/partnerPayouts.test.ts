import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { setModule } from "lib/modules";
import { buildStatement } from "lib/partners/engine";
import { parseCsv, readEtsyOrders } from "lib/partners/etsyCsv";
import { importEtsyOrders } from "lib/partners/ledger";
import {
  approveCommissions,
  partnerStatements,
  recordPayout,
  reverseCommissionByHand,
  voidPayout,
} from "lib/partners/payouts";
import { events } from "lib/providers";
import { setupTestContext } from "test/setup/testContext";

import { ETSY_CSV } from "../fixtures/etsy/ordersExport";

import type { ExecutionResult } from "graphql";
import type { Mock } from "bun:test";

/**
 * Approving commissions past their hold, partner statements, payouts and
 * reversals by hand, against a real database and through GraphQL
 */

const ORG = "org-partner-payouts";

const owner = { id: "user-payouts-owner", name: "Owner" };
const member = { id: "user-payouts-member", name: "Member" };

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

type Row = { date: string; id: string; value: number; adjusted?: number };

const csv = (rows: Row[]) =>
  [
    HEADER,
    ...rows.map((r) => {
      const total = r.value.toFixed(2);
      return `${r.date},${r.id},buyer-${r.id},JANE10,USD,${total},0.00,${total},${r.adjusted ?? ""}`;
    }),
  ].join("\n");

const LEVELS = [
  { from: 0, rate: 0.1 },
  { from: 500, rate: 0.15 },
];

/** Phase 0's conversions for JANE10 in ETSY_CSV, as the engine reads them */
const phase0Conversions = () =>
  readEtsyOrders(parseCsv(ETSY_CSV))
    .filter((o) => o.code === "JANE10")
    .map((o) => ({
      id: o.externalOrderId,
      externalOrderId: o.externalOrderId,
      occurredOn: o.saleDate,
      baseCents: o.baseCents,
      counted: !o.adjusted,
    }));

const dollars = (cents: number) => (cents / 100).toFixed(2);

const code = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

describe("partner payouts", () => {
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

  const emitted = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return emit.mock.calls.map(([event]) => event);
  };

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** Partners on, a program with a rule (flat 15% unless given), and Jane with code JANE10 */
  const seed = async (rule: { rate?: number; levels?: unknown } = {}) => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, levels) values ($1, $2, $3, $4)",
      [
        ORG,
        programId,
        rule.levels ? null : (rule.rate ?? 0.15),
        rule.levels ? JSON.stringify(rule.levels) : null,
      ],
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

  const importFiles = (programId: string, files: string[]) =>
    importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files,
      dryRun: false,
    });

  const importRows = (programId: string, rows: Row[]) =>
    importFiles(programId, [csv(rows)]);

  const approve = (programId: string, asOf: string) =>
    approveCommissions(ctx.db, { organizationId: ORG, programId, asOf });

  const commissions = async () =>
    (
      await ctx.pool.query<{
        external_order_id: string;
        status: string;
        rate: string;
        amount: string;
        approved_at: string | null;
      }>(
        `select v.external_order_id, c.status, c.rate, c.amount, c.approved_at
           from commission c join conversion v on v.id = c.conversion_id
          order by v.external_order_id`,
      )
    ).rows;

  const levelSales = async (partnerId: string) =>
    (
      await ctx.pool.query<{ level_sales: string }>(
        "select level_sales from partner where id = $1",
        [partnerId],
      )
    ).rows[0]?.level_sales;

  describe("approving commissions", () => {
    test("approves only commissions past their hold, once", async () => {
      const { programId } = await seed();
      await importFiles(programId, [ETSY_CSV]);

      const first = await approve(programId, "2026-12-07");
      expect(first.result).toEqual({ approvedCount: 1, approvedAmount: "4.05" });
      expect(first.events.map((e) => [e.type, e.data.status])).toEqual([
        ["mantle.commission.approved", "approved"],
      ]);
      expect(
        (await commissions()).map((c) => [c.external_order_id, c.status]),
      ).toEqual([
        ["1001", "approved"],
        ["1002", "pending"],
      ]);

      const second = await approve(programId, "2027-01-15");
      expect(second.result.approvedCount).toBe(1);
      expect(
        (await commissions()).map((c) => [c.external_order_id, c.status]),
      ).toEqual([
        ["1001", "approved"],
        ["1002", "approved"],
      ]);

      const before = await commissions();
      const again = await approve(programId, "2027-01-15");
      expect(again).toEqual({
        result: { approvedCount: 0, approvedAmount: "0.00" },
        events: [],
      });
      expect(await commissions()).toEqual(before);
    });

    test("conversions held for review never approve", async () => {
      const { programId } = await seed();
      await importFiles(programId, [ETSY_CSV]);
      await approve(programId, "2027-06-01");

      const { rows } = await ctx.pool.query(
        `select v.external_order_id, v.state, c.status
           from conversion v left join commission c on c.conversion_id = v.id
          where v.state <> 'counted'`,
      );
      expect(rows).toEqual([
        { external_order_id: "1003", state: "review", status: null },
      ]);
    });

    test("a level reached by approved sales applies from the next order and is kept", async () => {
      const { programId, partnerId } = await seed({ levels: LEVELS });
      await importRows(programId, [
        { date: "11/01/26", id: "a", value: 480 },
        { date: "11/02/26", id: "b", value: 40 },
        { date: "11/03/26", id: "c", value: 100 },
        { date: "12/20/26", id: "d", value: 10 },
      ]);
      // Nothing is approved yet, so every order earns the first level
      expect((await commissions()).map((c) => c.rate)).toEqual([
        "0.1000",
        "0.1000",
        "0.1000",
        "0.1000",
      ]);

      await approve(programId, "2027-01-05");

      expect(
        (await commissions()).map((c) => [
          c.external_order_id,
          c.status,
          c.rate,
          c.amount,
        ]),
      ).toEqual([
        ["a", "approved", "0.1000", "48.00"],
        ["b", "approved", "0.1000", "4.00"],
        ["c", "approved", "0.1500", "15.00"],
        ["d", "pending", "0.1500", "1.50"],
      ]);
      expect(await levelSales(partnerId)).toBe("620.00");
    });

    test("a flat rate approves at that rate and records the approved sales", async () => {
      const { programId, partnerId } = await seed({ rate: 0.15 });
      await importRows(programId, [
        { date: "11/01/26", id: "a", value: 480 },
        { date: "11/02/26", id: "b", value: 40 },
        { date: "12/20/26", id: "c", value: 10 },
      ]);

      await approve(programId, "2027-01-05");

      expect(
        (await commissions()).map((c) => [c.status, c.rate, c.amount]),
      ).toEqual([
        ["approved", "0.1500", "72.00"],
        ["approved", "0.1500", "6.00"],
        ["pending", "0.1500", "1.50"],
      ]);
      expect(await levelSales(partnerId)).toBe("520.00");
    });

    test("through GraphQL, owners and admins approve and events go out after commit", async () => {
      const { programId } = await seed();
      await importFiles(programId, [ETSY_CSV]);
      emit.mockClear();

      const APPROVE = /* GraphQL */ `
        mutation ($input: ApprovePartnerCommissionsInput!) {
          approvePartnerCommissions(input: $input) { approvedCount approvedAmount }
        }
      `;
      const input = { organizationId: ORG, programId, asOf: "2027-01-15" };

      const denied = await asMember().execute(APPROVE, { input });
      expect(code(denied)).toBe("FORBIDDEN");

      await setModule(ctx.db, ORG, "partners", false);
      const off = await asOwner().execute(APPROVE, { input });
      expect(code(off)).toBe("MODULE_DISABLED");
      await setModule(ctx.db, ORG, "partners", true);

      const result = await asOwner().execute(APPROVE, { input });
      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual({
        approvePartnerCommissions: { approvedCount: 2, approvedAmount: "10.80" },
      });

      const sent = await emitted();
      expect(sent.map((e) => e.type)).toEqual([
        "mantle.commission.approved",
        "mantle.commission.approved",
      ]);
      expect(JSON.stringify(sent)).not.toContain("buyer");
    });
  });

  describe("partner statements", () => {
    const settings = { holdDays: 30, minimumPayoutCents: 2500, levels: LEVELS };

    test("equal the engine's statement for phase 0's orders", async () => {
      const { programId, partnerId } = await seed({ levels: LEVELS });
      await importFiles(programId, [ETSY_CSV]);
      await ctx.pool.query(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on) values ($1, $2, 1.00, 'USD', '2026-12-08')",
        [ORG, partnerId],
      );
      // A voided payout does not count
      await ctx.pool.query(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on, voided_at) values ($1, $2, 5.00, 'USD', '2026-12-08', now())",
        [ORG, partnerId],
      );

      for (const asOf of ["2026-12-07", "2027-01-15"]) {
        await approve(programId, asOf);
        const expected = buildStatement(
          phase0Conversions(),
          {},
          [100],
          settings,
          asOf,
        );

        const [statement] = await partnerStatements(ctx.db, ORG, programId, asOf);
        expect(statement).toEqual({
          partnerId,
          partnerName: "Jane Doe",
          lifetimeSales: dollars(expected.lifetimeSalesCents),
          levelSales: dollars(expected.levelSalesCents),
          currentRate: expected.currentRate.toFixed(4),
          earned: dollars(expected.earnedCents),
          paid: dollars(expected.paidCents),
          owed: dollars(expected.owedCents),
          clawedBack: "0.00",
          writtenOff: "0.00",
          payNow: expected.payNow,
          finalPayment: false,
          pendingCount: expected.pending.length,
          pendingAmount: dollars(
            expected.pending.reduce((sum, p) => sum + p.commissionCents, 0),
          ),
          dueCount: 0,
          reviewCount: expected.review.length,
          conversionCount: expected.eligible.length + expected.pending.length,
        });
      }

      const [last] = await partnerStatements(ctx.db, ORG, programId, "2027-01-15");
      expect(last).toMatchObject({
        earned: "7.20",
        paid: "1.00",
        owed: "6.20",
        payNow: false,
        pendingCount: 0,
        reviewCount: 1,
        conversionCount: 2,
      });
    });

    test("count what is past its hold but not approved yet as due", async () => {
      const { programId } = await seed();
      await importFiles(programId, [ETSY_CSV]);

      const [statement] = await partnerStatements(ctx.db, ORG, programId, "2027-01-15");
      expect(statement).toMatchObject({
        earned: "0.00",
        pendingCount: 2,
        pendingAmount: "10.80",
        dueCount: 2,
        lifetimeSales: "72.00",
        levelSales: "0.00",
        currentRate: "0.1500",
      });
    });

    test("keep the level reached after an approved sale is reversed", async () => {
      const { programId, partnerId } = await seed({ levels: LEVELS });
      await importRows(programId, [{ date: "11/01/26", id: "a", value: 600 }]);
      await approve(programId, "2026-12-07");
      // Partly refunded after approval, with no tax column to tell the items apart
      await importRows(programId, [
        { date: "11/01/26", id: "a", value: 600, adjusted: 300 },
      ]);

      const [statement] = await partnerStatements(ctx.db, ORG, programId, "2026-12-08");
      expect(statement).toMatchObject({
        lifetimeSales: "0.00",
        levelSales: "600.00",
        currentRate: "0.1500",
        earned: "0.00",
        reviewCount: 1,
      });
      expect(await levelSales(partnerId)).toBe("600.00");
    });

    test("any member reads them through GraphQL, with Partners off too", async () => {
      const { programId } = await seed();
      await importFiles(programId, [ETSY_CSV]);
      await approve(programId, "2027-01-15");
      await setModule(ctx.db, ORG, "partners", false);

      const STATEMENTS = /* GraphQL */ `
        query ($organizationId: String!, $programId: UUID!, $asOf: Date) {
          partnerStatements(organizationId: $organizationId, programId: $programId, asOf: $asOf) {
            partnerName earned owed payNow currentRate
          }
        }
      `;
      const variables = { organizationId: ORG, programId, asOf: "2027-01-15" };

      const result = await asMember().execute(STATEMENTS, variables);
      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual({
        partnerStatements: [
          {
            partnerName: "Jane Doe",
            earned: "10.80",
            owed: "10.80",
            payNow: false,
            currentRate: "0.1500",
          },
        ],
      });

      const outsider = await ctx
        .graphqlAs({ id: "user-outsider", name: "Outsider" }, ["org-other"])
        .execute(STATEMENTS, variables);
      expect(code(outsider)).toBe("FORBIDDEN");
    });
  });
  describe("payouts", () => {
    /** Approved commissions of $15.00, $12.00 and $3.00 (flat 15%), owed $30.00 */
    const seedOwed = async () => {
      const seeded = await seed();
      await importRows(seeded.programId, [
        { date: "11/01/26", id: "a", value: 100 },
        { date: "11/02/26", id: "b", value: 80 },
        { date: "11/03/26", id: "c", value: 20 },
      ]);
      await approve(seeded.programId, "2027-01-05");
      return seeded;
    };

    const pay = (
      partnerId: string,
      input: { amount?: string; disclosureChecked?: boolean } = {},
    ) =>
      recordPayout(ctx.db, ORG, {
        partnerId,
        paidOn: "2027-01-06",
        method: "PayPal",
        reference: "PP-1",
        disclosureChecked: true,
        recordedBy: owner.id,
        ...input,
      });

    const owed = async (programId: string) =>
      (await partnerStatements(ctx.db, ORG, programId, "2027-01-06"))[0]?.owed;

    const paidRows = async () =>
      (
        await ctx.pool.query<{
          external_order_id: string;
          status: string;
          payout_id: string | null;
          paid: boolean;
        }>(
          `select v.external_order_id, c.status, c.payout_id, c.paid_at is not null as paid
             from commission c join conversion v on v.id = c.conversion_id
            order by v.external_order_id`,
        )
      ).rows;

    test("pays the whole amount owed by default", async () => {
      const { programId, partnerId } = await seedOwed();

      const { payoutId, events } = await pay(partnerId);

      const { rows } = await ctx.pool.query(
        "select amount, currency, paid_on::text, method, reference, recorded_by, origin, disclosure_checked from payout",
      );
      expect(rows).toEqual([
        {
          amount: "30.00",
          currency: "USD",
          paid_on: "2027-01-06",
          method: "PayPal",
          reference: "PP-1",
          recorded_by: owner.id,
          origin: "mantle",
          disclosure_checked: true,
        },
      ]);
      expect(await paidRows()).toEqual([
        { external_order_id: "a", status: "paid", payout_id: payoutId, paid: true },
        { external_order_id: "b", status: "paid", payout_id: payoutId, paid: true },
        { external_order_id: "c", status: "paid", payout_id: payoutId, paid: true },
      ]);
      expect(events.map((e) => [e.type, e.data.payoutId])).toEqual([
        ["mantle.commission.paid", payoutId],
        ["mantle.commission.paid", payoutId],
        ["mantle.commission.paid", payoutId],
      ]);
      expect(await owed(programId)).toBe("0.00");

      await expect(pay(partnerId)).rejects.toThrow("Nothing is owed to Jane Doe");
    });

    test("is paid on the workspace's day when no date is given", async () => {
      // UTC+14, so its day is not UTC's for 14 hours of every day
      const timeZone = "Pacific/Kiritimati";
      await ctx.pool.query(
        "insert into organization_settings (organization_id, timezone) values ($1, $2)",
        [ORG, timeZone],
      );
      const { partnerId } = await seedOwed();

      await recordPayout(ctx.db, ORG, {
        partnerId,
        disclosureChecked: true,
        recordedBy: owner.id,
      });

      const { rows } = await ctx.pool.query(
        "select paid_on::text from payout",
      );
      expect(rows).toEqual([
        {
          paid_on: new Intl.DateTimeFormat("en-CA", { timeZone }).format(
            new Date(),
          ),
        },
      ]);
    });

    test("an amount below the minimum carries over unless one is entered", async () => {
      const { programId, partnerId } = await seed({ rate: 0.1 });
      await importFiles(programId, [ETSY_CSV]);
      await approve(programId, "2027-01-15");

      await expect(pay(partnerId)).rejects.toThrow(
        "Owed $7.20 is below the $25.00 minimum; it carries over",
      );
      expect((await ctx.pool.query("select 1 from payout")).rowCount).toBe(0);

      // Entered by hand, it is paid
      await pay(partnerId, { amount: "7.20" });
      expect((await paidRows()).map((r) => r.status)).toEqual(["paid", "paid"]);
      expect(await owed(programId)).toBe("0.00");
    });

    test("is refused until they signed the partner agreement", async () => {
      const { partnerId } = await seedOwed();
      await ctx.pool.query(
        "update partner set agreement_signed_on = null where id = $1",
        [partnerId],
      );

      await expect(pay(partnerId)).rejects.toThrow(
        "Record when they signed the partner agreement before paying",
      );
      expect((await ctx.pool.query("select 1 from payout")).rowCount).toBe(0);
    });

    test("is refused until their tax form is received", async () => {
      const { partnerId } = await seedOwed();
      await ctx.pool.query(
        "update partner set tax_form_status = 'requested' where id = $1",
        [partnerId],
      );

      await expect(pay(partnerId)).rejects.toThrow(
        "Record their W-9 before paying",
      );
      expect((await ctx.pool.query("select 1 from payout")).rowCount).toBe(0);
    });

    test("is refused until their disclosure is checked", async () => {
      const { partnerId } = await seedOwed();

      await expect(pay(partnerId, { disclosureChecked: false })).rejects.toThrow(
        "Confirm their recent posts say they earn from their code",
      );
      expect((await ctx.pool.query("select 1 from payout")).rowCount).toBe(0);
    });

    test("a smaller amount pays the oldest commissions that fit", async () => {
      const { programId, partnerId } = await seedOwed();

      await pay(partnerId, { amount: "27.00" });

      expect((await paidRows()).map((r) => [r.external_order_id, r.status])).toEqual([
        ["a", "paid"],
        ["b", "paid"],
        ["c", "approved"],
      ]);
      expect(await owed(programId)).toBe("3.00");

      await expect(pay(partnerId, { amount: "3.01" })).rejects.toThrow(
        "more than the $3.00 owed",
      );
    });

    test("an amount typed in must pay whole commissions", async () => {
      const { programId, partnerId } = await seedOwed();

      // $20.00 would pay a's $15.00 and part of b's $12.00
      await expect(pay(partnerId, { amount: "20.00" })).rejects.toMatchObject({
        code: "SPLITS_COMMISSION",
        message: "Pay $15.00 or $27.00 so every commission is paid whole",
      });
      await expect(pay(partnerId, { amount: "10.00" })).rejects.toMatchObject({
        code: "SPLITS_COMMISSION",
        message: "Pay $15.00 so every commission is paid whole",
      });
      expect((await ctx.pool.query("select 1 from payout")).rowCount).toBe(0);

      // Whole, it is paid even below the minimum
      await pay(partnerId, { amount: "15.00" });
      expect((await paidRows()).map((r) => [r.external_order_id, r.status])).toEqual([
        ["a", "paid"],
        ["b", "approved"],
        ["c", "approved"],
      ]);
      expect(await owed(programId)).toBe("15.00");

      await expect(pay(partnerId, { amount: "14.00" })).rejects.toMatchObject({
        code: "SPLITS_COMMISSION",
        message: "Pay $12.00 or $15.00 so every commission is paid whole",
      });
      await pay(partnerId, { amount: "15.00" });
      expect((await paidRows()).map((r) => r.status)).toEqual([
        "paid",
        "paid",
        "paid",
      ]);
    });

    test("voiding returns its commissions to approved, once", async () => {
      const { programId, partnerId } = await seedOwed();
      const { payoutId } = await pay(partnerId);

      const voided = await voidPayout(ctx.db, ORG, {
        payoutId,
        reason: "Sent to the wrong account",
      });
      expect(voided.map((e) => [e.type, e.data.status, e.data.payoutId])).toEqual([
        ["mantle.commission.approved", "approved", null],
        ["mantle.commission.approved", "approved", null],
        ["mantle.commission.approved", "approved", null],
      ]);
      expect(await paidRows()).toEqual([
        { external_order_id: "a", status: "approved", payout_id: null, paid: false },
        { external_order_id: "b", status: "approved", payout_id: null, paid: false },
        { external_order_id: "c", status: "approved", payout_id: null, paid: false },
      ]);
      expect(await owed(programId)).toBe("30.00");

      const { rows } = await ctx.pool.query(
        "select void_reason, voided_at is not null as voided from payout",
      );
      expect(rows).toEqual([
        { void_reason: "Sent to the wrong account", voided: true },
      ]);

      expect(await voidPayout(ctx.db, ORG, { payoutId, reason: null })).toEqual(
        [],
      );
      expect(
        (await ctx.pool.query("select void_reason from payout")).rows,
      ).toEqual([{ void_reason: "Sent to the wrong account" }]);
    });

    test("through GraphQL, owners and admins record and void payouts", async () => {
      const { programId, partnerId } = await seedOwed();
      emit.mockClear();

      const RECORD = /* GraphQL */ `
        mutation ($input: RecordPartnerPayoutInput!) {
          recordPartnerPayout(input: $input) {
            payout { rowId amount paidOn method reference disclosureChecked }
          }
        }
      `;
      const VOID = /* GraphQL */ `
        mutation ($input: VoidPartnerPayoutInput!) {
          voidPartnerPayout(input: $input) { payout { rowId voidReason } }
        }
      `;
      const input = {
        partnerId,
        paidOn: "2027-01-06",
        method: "PayPal",
        reference: "PP-1",
        disclosureChecked: true,
      };

      const denied = await asMember().execute(RECORD, { input });
      expect(code(denied)).toBe("FORBIDDEN");
      const outsider = await ctx
        .graphqlAs({ id: "user-outsider", name: "Outsider" }, ["org-other"])
        .execute(RECORD, { input });
      expect(code(outsider)).toBe("FORBIDDEN");

      const noForm = await asOwner().execute(RECORD, {
        input: { ...input, disclosureChecked: false },
      });
      expect(noForm.errors?.[0]?.message).toBe(
        "Confirm their recent posts say they earn from their code",
      );

      const result = await asOwner().execute<{
        recordPartnerPayout: { payout: { rowId: string; amount: string } };
      }>(RECORD, { input });
      expect(result.errors).toBeUndefined();
      expect(result.data?.recordPartnerPayout.payout).toMatchObject({
        amount: "30.00",
        paidOn: "2027-01-06",
        method: "PayPal",
        reference: "PP-1",
        disclosureChecked: true,
      });
      expect((await emitted()).map((e) => e.type)).toEqual([
        "mantle.commission.paid",
        "mantle.commission.paid",
        "mantle.commission.paid",
      ]);
      const payoutId = result.data!.recordPartnerPayout.payout.rowId;

      // Payouts are read-only over the generated CRUD
      const generated = await asOwner().execute(
        "mutation ($id: UUID!) { deletePayout(input: { rowId: $id }) { clientMutationId } }",
        { id: payoutId },
      );
      expect(generated.errors).toBeDefined();

      const voidDenied = await asMember().execute(VOID, {
        input: { payoutId, reason: "wrong" },
      });
      expect(code(voidDenied)).toBe("FORBIDDEN");

      const voided = await asOwner().execute(VOID, {
        input: { payoutId, reason: "wrong" },
      });
      expect(voided.errors).toBeUndefined();
      expect(voided.data).toEqual({
        voidPartnerPayout: { payout: { rowId: payoutId, voidReason: "wrong" } },
      });
      expect(await owed(programId)).toBe("30.00");
    });
  });
  describe("reversing a commission by hand", () => {
    const seedOwed = async () => {
      const seeded = await seed();
      await importRows(seeded.programId, [
        { date: "11/01/26", id: "a", value: 100 },
        { date: "11/02/26", id: "b", value: 80 },
        { date: "11/03/26", id: "c", value: 20 },
      ]);
      await approve(seeded.programId, "2027-01-05");
      return seeded;
    };

    const commissionId = async (externalOrderId: string) =>
      (
        await ctx.pool.query<{ id: string }>(
          "select c.id from commission c join conversion v on v.id = c.conversion_id where v.external_order_id = $1",
          [externalOrderId],
        )
      ).rows[0]!.id;

    const reverse = async (externalOrderId: string, reason: "fraud" | "other") =>
      reverseCommissionByHand(ctx.db, ORG, {
        commissionId: await commissionId(externalOrderId),
        reason,
        note: "Ordered by a friend for the code",
        decidedBy: owner.id,
      });

    const statement = async (programId: string) =>
      (await partnerStatements(ctx.db, ORG, programId, "2027-03-01"))[0];

    test("a fraud reversal of an approved commission lowers what is owed", async () => {
      const { programId, partnerId } = await seedOwed();

      const events = await reverse("a", "fraud");
      expect(events.map((e) => [e.type, e.data.reversalReason])).toEqual([
        ["mantle.commission.reversed", "fraud"],
      ]);
      expect(await statement(programId)).toMatchObject({
        earned: "15.00",
        owed: "15.00",
        conversionCount: 2,
      });

      const { rows } = await ctx.pool.query(
        `select c.status, c.reversal_reason, c.note, v.state, v.decided_by
           from commission c join conversion v on v.id = c.conversion_id
          where c.id = $1`,
        [await commissionId("a")],
      );
      expect(rows).toEqual([
        {
          status: "reversed",
          reversal_reason: "fraud",
          note: "Ordered by a friend for the code",
          state: "excluded",
          decided_by: owner.id,
        },
      ]);
      // The level reached stays
      expect(await levelSales(partnerId)).toBe("200.00");

      expect(await reverse("a", "other")).toEqual([]);
    });

    test("reversing a paid commission makes owed negative, and the next payout nets it", async () => {
      const { programId, partnerId } = await seedOwed();
      await recordPayout(ctx.db, ORG, {
        partnerId,
        disclosureChecked: true,
        recordedBy: owner.id,
      });

      await reverse("a", "fraud");
      expect((await statement(programId))?.owed).toBe("-15.00");
      await expect(
        recordPayout(ctx.db, ORG, {
          partnerId,
          disclosureChecked: true,
          recordedBy: owner.id,
        }),
      ).rejects.toThrow("Nothing is owed");

      await importRows(programId, [
        { date: "11/01/26", id: "a", value: 100 },
        { date: "11/02/26", id: "b", value: 80 },
        { date: "11/03/26", id: "c", value: 20 },
        { date: "01/10/27", id: "d", value: 400 },
      ]);
      await approve(programId, "2027-02-15");
      expect((await statement(programId))?.owed).toBe("45.00");

      await recordPayout(ctx.db, ORG, {
        partnerId,
        disclosureChecked: true,
        recordedBy: owner.id,
      });

      const { rows } = await ctx.pool.query(
        "select amount from payout order by created_at",
      );
      expect(rows.map((r) => r.amount)).toEqual(["30.00", "45.00"]);
      expect(await statement(programId)).toMatchObject({ owed: "0.00" });
      expect(
        (await commissions()).map((c) => [c.external_order_id, c.status]),
      ).toEqual([
        ["a", "reversed"],
        ["b", "paid"],
        ["c", "paid"],
        ["d", "paid"],
      ]);
    });

    test("through GraphQL, owners and admins reverse and the event goes out", async () => {
      await seedOwed();
      emit.mockClear();
      const id = await commissionId("b");

      const REVERSE = /* GraphQL */ `
        mutation ($input: ReversePartnerCommissionInput!) {
          reversePartnerCommission(input: $input) {
            commission { rowId status reversalReason note }
          }
        }
      `;
      const input = { commissionId: id, reason: "FRAUD", note: "Self order" };

      const denied = await asMember().execute(REVERSE, { input });
      expect(code(denied)).toBe("FORBIDDEN");

      const result = await asOwner().execute(REVERSE, { input });
      expect(result.errors).toBeUndefined();
      expect(result.data).toEqual({
        reversePartnerCommission: {
          commission: {
            rowId: id,
            status: "reversed",
            reversalReason: "fraud",
            note: "Self order",
          },
        },
      });
      expect((await emitted()).map((e) => e.type)).toEqual([
        "mantle.commission.reversed",
      ]);
    });
  });
});
