import { describe, expect, test } from "bun:test";

import { importEtsyOrders, resolveConversion } from "lib/partners/ledger";
import { setupTestContext } from "test/setup/testContext";

/**
 * The partner ledger against a real database: imports are idempotent,
 * re-rating moves only pending commissions, reviews reverse and decisions
 * reopen, and a level once reached is kept
 */

const ORG = "org-ledger";

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

type Row = {
  date: string;
  id: string;
  value: number;
  code?: string;
  adjusted?: number;
};

const csv = (rows: Row[]) =>
  [
    HEADER,
    ...rows.map((r) => {
      const total = r.value.toFixed(2);
      return `${r.date},${r.id},buyer-${r.id},${r.code ?? "JANE10"},USD,${total},0.00,${total},${r.adjusted ?? ""}`;
    }),
  ].join("\n");

describe("partner ledger", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seed = async (rule: { rate?: number; levels?: unknown } = {}) => {
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name) values ($1, 'Jane', 'Doe') returning id",
      [ORG],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-11-01') returning id",
      [ORG, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10')",
      [ORG, partnerId],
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

    return { programId, partnerId };
  };

  const LEVELS = [
    { from: 0, rate: 0.1 },
    { from: 500, rate: 0.15 },
  ];

  const run = (programId: string, rows: Row[]) =>
    importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [csv(rows)],
      dryRun: false,
    });

  const commissions = async () =>
    (
      await ctx.pool.query<{
        external_order_id: string;
        status: string;
        rate: string;
        amount: string;
        reversal_reason: string | null;
      }>(
        `select v.external_order_id, c.status, c.rate, c.amount, c.reversal_reason
           from commission c join conversion v on v.id = c.conversion_id
          order by v.external_order_id`,
      )
    ).rows;

  const snapshot = async () => ({
    conversions: (await ctx.pool.query("select * from conversion order by id"))
      .rows,
    commissions: (await ctx.pool.query("select * from commission order by id"))
      .rows,
  });

  const approve = (externalOrderId: string) =>
    ctx.pool.query(
      `update commission set status = 'approved', approved_at = now()
        where conversion_id = (select id from conversion where external_order_id = $1)`,
      [externalOrderId],
    );

  test("applying the same import twice changes nothing", async () => {
    const { programId } = await seed();
    const rows = [
      { date: "11/02/26", id: "2001", value: 30 },
      { date: "11/03/26", id: "2002", value: 50 },
    ];

    const first = await run(programId, rows);
    expect(first.result.newConversions).toBe(2);
    expect(first.events.map((e) => e.type)).toEqual([
      "mantle.commission.created",
      "mantle.commission.created",
    ]);
    const before = await snapshot();

    const second = await run(programId, rows);
    expect(second.result).toMatchObject({
      newConversions: 0,
      updatedConversions: 0,
      unchangedConversions: 2,
    });
    expect(second.events).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test("a late earlier order re-rates pending commissions and keeps approved rates", async () => {
    const { programId, partnerId } = await seed({ levels: LEVELS });
    await run(programId, [
      { date: "11/01/26", id: "3001", value: 600 },
      { date: "11/20/26", id: "3003", value: 100 },
    ]);
    expect((await commissions()).map((c) => c.rate)).toEqual([
      "0.1000",
      "0.1000",
    ]);

    // 3001 cleared its hold; the rule changes after it was approved
    await approve("3001");
    await ctx.pool.query("update partner set level_sales = 600 where id = $1", [
      partnerId,
    ]);
    await ctx.pool.query(
      "update commission_rule set levels = $1 where program_id = $2",
      [
        JSON.stringify([
          { from: 0, rate: 0.12 },
          { from: 500, rate: 0.15 },
        ]),
        programId,
      ],
    );

    await run(programId, [
      { date: "11/01/26", id: "3001", value: 600 },
      { date: "11/10/26", id: "3002", value: 50 },
      { date: "11/20/26", id: "3003", value: 100 },
    ]);

    expect(await commissions()).toEqual([
      expect.objectContaining({
        external_order_id: "3001",
        status: "approved",
        rate: "0.1000",
        amount: "60.00",
      }),
      expect.objectContaining({
        external_order_id: "3002",
        status: "pending",
        rate: "0.1500",
        amount: "7.50",
      }),
      expect.objectContaining({
        external_order_id: "3003",
        status: "pending",
        rate: "0.1500",
        amount: "15.00",
      }),
    ]);
  });

  test("a conversion going to review reverses its pending commission, and COUNT reopens it", async () => {
    const { programId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "4001", value: 40 }]);

    const adjusted = await run(programId, [
      { date: "11/02/26", id: "4001", value: 40, adjusted: 30 },
    ]);
    expect(adjusted.result.review).toEqual([
      expect.objectContaining({
        externalOrderId: "4001",
        partnerName: "Jane Doe",
        reason: "adjusted",
      }),
    ]);
    expect(adjusted.events.map((e) => e.type)).toEqual([
      "mantle.commission.reversed",
    ]);
    expect(await commissions()).toEqual([
      expect.objectContaining({ status: "reversed", reversal_reason: "adjusted" }),
    ]);

    const conversionId = (
      await ctx.pool.query<{ id: string }>("select id from conversion")
    ).rows[0]!.id;
    const events = await resolveConversion(ctx.db, ORG, {
      conversionId,
      decision: "COUNT",
      decidedBy: "user-1",
    });

    expect(events.map((e) => e.type)).toEqual(["mantle.commission.created"]);
    expect(await commissions()).toEqual([
      expect.objectContaining({
        status: "pending",
        reversal_reason: null,
        amount: "6.00",
      }),
    ]);
    const { rows } = await ctx.pool.query(
      "select state, decided_by from conversion",
    );
    expect(rows[0]).toEqual({ state: "counted", decided_by: "user-1" });
  });

  test("a pending commission after a reversed, once approved sale keeps the level reached", async () => {
    const { programId, partnerId } = await seed({ levels: LEVELS });
    await run(programId, [{ date: "11/01/26", id: "5001", value: 600 }]);
    await approve("5001");
    await ctx.pool.query("update partner set level_sales = 600 where id = $1", [
      partnerId,
    ]);

    // Refunded after approval, then a new order
    await run(programId, [
      { date: "11/01/26", id: "5001", value: 600, adjusted: 0 },
      { date: "12/05/26", id: "5002", value: 100 },
    ]);

    expect(await commissions()).toEqual([
      expect.objectContaining({ external_order_id: "5001", status: "reversed" }),
      expect.objectContaining({
        external_order_id: "5002",
        status: "pending",
        rate: "0.1500",
        amount: "15.00",
      }),
    ]);
  });

  test("a program without a commission rule records conversions but no commissions", async () => {
    const { programId } = await seed();
    await ctx.pool.query("delete from commission_rule");

    const { result } = await run(programId, [
      { date: "11/02/26", id: "6001", value: 30 },
    ]);
    expect(result).toMatchObject({
      newConversions: 1,
      missingCommissionRule: true,
    });
    expect(await commissions()).toEqual([]);

    // Once a rule exists, importing again creates the commission
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.15)",
      [ORG, programId],
    );
    const again = await run(programId, [
      { date: "11/02/26", id: "6001", value: 30 },
    ]);
    expect(again.result.missingCommissionRule).toBe(false);
    expect(await commissions()).toEqual([
      expect.objectContaining({ amount: "4.50" }),
    ]);
  });

  test("a partner's own rule overrides the program's, only within its program", async () => {
    const { programId, partnerId } = await seed();
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, partner_id, rate, effective_on) values ($1, $2, $3, 0.2, '2026-11-01')",
      [ORG, programId, partnerId],
    );
    await run(programId, [{ date: "11/02/26", id: "7001", value: 50 }]);
    expect((await commissions())[0]).toMatchObject({
      rate: "0.2000",
      amount: "10.00",
    });

    // A rule filed under another program is ignored
    const otherProgram = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Other') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "update commission_rule set program_id = $1 where partner_id = $2",
      [otherProgram, partnerId],
    );
    await run(programId, [{ date: "11/03/26", id: "7002", value: 50 }]);
    expect((await commissions())[1]).toMatchObject({
      rate: "0.1500",
      amount: "7.50",
    });
  });

  test("a partner's own rule reaches only orders from the day it takes effect", async () => {
    const { programId, partnerId } = await seed();
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, partner_id, rate, effective_on) values ($1, $2, $3, 0.2, '2026-11-10')",
      [ORG, programId, partnerId],
    );
    await run(programId, [
      { date: "11/02/26", id: "7101", value: 50 },
      { date: "11/12/26", id: "7102", value: 50 },
    ]);
    expect((await commissions()).map((c) => c.rate)).toEqual([
      "0.1500",
      "0.2000",
    ]);
  });

  test("another program's partner code is not reported as a shop-wide promo", async () => {
    const { programId } = await seed();
    const otherProgram = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Wholesale') returning id",
      [ORG],
    );
    const personId = await one(
      "insert into person (organization_id, first_name) values ($1, 'Sam') returning id",
      [ORG],
    );
    const samId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-11-01') returning id",
      [ORG, otherProgram, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'SAM5')",
      [ORG, samId],
    );

    const { result } = await run(programId, [
      { date: "11/02/26", id: "8001", value: 30, code: "SAM5" },
      { date: "11/02/26", id: "8002", value: 30, code: "SPRING" },
    ]);
    expect(result.unmatchedCodes).toEqual([{ code: "SPRING", orders: 1 }]);
    expect(result.newConversions).toBe(0);
  });
});
