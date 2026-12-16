import { describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import { importEtsyOrders } from "lib/partners/ledger";
import { approveDueCommissions } from "lib/partners/scheduler";
import { setupTestContext } from "test/setup/testContext";

/**
 * Partners automation: commissions past their hold are approved daily in
 * every workspace with Partners on, and synced coupon orders newer than the
 * last import are counted so the owner knows to import
 */

const ORG = "org-partner-automation";
const OFF_ORG = "org-partner-automation-off";
const member = { id: "user-automation-member", name: "Member" };

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

const STATUS = /* GraphQL */ `
  query ($organizationId: String!) {
    partnerImportStatus(organizationId: $organizationId) {
      lastImportAt
      lastImportedOrderOn
      unimportedCouponOrders
    }
  }
`;

type Status = {
  partnerImportStatus: {
    lastImportAt: string | null;
    lastImportedOrderOn: string | null;
    unimportedCouponOrders: number;
  };
};

describe("partners automation", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seed = async (org: string) => {
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [org],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.10)",
      [org, programId],
    );
    const personId = await one(
      "insert into person (organization_id, first_name) values ($1, 'Jane') returning id",
      [org],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-10-01') returning id",
      [org, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10')",
      [org, partnerId],
    );
    return programId;
  };

  const importInto = (org: string, programId: string, rows: string[]) =>
    importEtsyOrders(ctx.db, {
      organizationId: org,
      programId,
      files: [[HEADER, ...rows].join("\n")],
      dryRun: false,
    });

  const statuses = async (org: string) =>
    (
      await ctx.pool.query(
        "select c.status from commission c where c.organization_id = $1",
        [org],
      )
    ).rows.map((r) => r.status);

  test("the daily run approves due commissions only where Partners is on", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const onProgram = await seed(ORG);
    const offProgram = await seed(OFF_ORG);
    const sale = "11/02/26,1001,b1,JANE10,USD,100.00,0.00,100.00,";
    await importInto(ORG, onProgram, [sale]);
    await importInto(OFF_ORG, offProgram, [sale]);

    // Still within the 30-day hold
    expect(await approveDueCommissions(ctx.db, "2026-11-20")).toBe(0);

    expect(await approveDueCommissions(ctx.db, "2026-12-05")).toBe(1);
    expect(await statuses(ORG)).toEqual(["approved"]);
    expect(await statuses(OFF_ORG)).toEqual(["pending"]);

    // Running again the same day approves nothing new
    expect(await approveDueCommissions(ctx.db, "2026-12-05")).toBe(0);
  });

  test("synced coupon orders newer than the last import are counted until imported", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await seed(ORG);
    const order = (id: string, placedAt: string, metadata: object, status = "paid") =>
      ctx.pool.query(
        "insert into channel_order (organization_id, provider, external_id, status, placed_at, metadata) values ($1, 'etsy', $2, $3, $4, $5)",
        [ORG, id, status, placedAt, JSON.stringify(metadata)],
      );
    await order("1001", "2026-11-02T15:00:00Z", { discount: 10 });
    await order("1002", "2026-11-25T15:00:00Z", { discount: 4.5 });
    await order("1003", "2026-11-26T15:00:00Z", { discount: 0 });
    await order("1004", "2026-11-27T15:00:00Z", { discount: 3 }, "cancelled");
    await order("1005", "2026-11-28T15:00:00Z", { etsyStatus: "Paid" });

    const status = async () => {
      const result = await ctx
        .graphqlAs(member, [ORG], ["member"])
        .execute<Status>(STATUS, { organizationId: ORG });
      expect(result.errors).toBeUndefined();
      return result.data!.partnerImportStatus;
    };

    // Never imported: every coupon order counts
    expect(await status()).toEqual({
      lastImportAt: null,
      lastImportedOrderOn: null,
      unimportedCouponOrders: 2,
    });

    // An export through Nov 20 (its latest sale is uncoded) credits 1001
    await importInto(ORG, programId, [
      "11/02/26,1001,b1,JANE10,USD,100.00,10.00,90.00,",
      "11/20/26,1010,b9,,USD,20.00,0.00,20.00,",
    ]);
    const after = await status();
    expect(after.lastImportedOrderOn).toBe("2026-11-20");
    expect(after.lastImportAt).not.toBeNull();
    expect(after.unimportedCouponOrders).toBe(1);

    // An older export never moves the date back
    await importInto(ORG, programId, [
      "10/15/26,0990,b8,,USD,20.00,0.00,20.00,",
    ]);
    expect((await status()).lastImportedOrderOn).toBe("2026-11-20");

    // A dry run records nothing
    await importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [[HEADER, "12/01/26,1020,b7,,USD,20.00,0.00,20.00,"].join("\n")],
      dryRun: true,
    });
    expect((await status()).lastImportedOrderOn).toBe("2026-11-20");
  });
});
