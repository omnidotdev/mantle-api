import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { setModule } from "lib/modules";
import { buildStatement } from "lib/partners/engine";
import { parseCsv, readEtsyOrders } from "lib/partners/etsyCsv";
import { importEtsyOrders } from "lib/partners/ledger";
import { approveCommissions, partnerStatements } from "lib/partners/payouts";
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
      "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status) values ($1, $2, $3, '2026-10-01', 'received') returning id",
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
          payNow: expected.payNow,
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
      // Refunded after approval
      await importRows(programId, [
        { date: "11/01/26", id: "a", value: 600, adjusted: 0 },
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
});
