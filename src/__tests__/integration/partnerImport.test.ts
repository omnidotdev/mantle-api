import { describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import { setupTestContext } from "test/setup/testContext";

import {
  BUYER_DETAILS,
  ETSY_ORDERS_WITH_BUYERS,
} from "../fixtures/etsy/ordersExport";

import type { ExecutionResult } from "graphql";

/**
 * `importEtsyPartnerOrders`: Etsy Orders exports attributed to partner codes
 * through GraphQL, for owners and admins of a workspace with Partners on
 */

const ORG = "org-partner-import";

const owner = { id: "user-import-owner", name: "Owner" };
const member = { id: "user-import-member", name: "Member" };

const IMPORT = /* GraphQL */ `
  mutation ($input: ImportEtsyPartnerOrdersInput!) {
    importEtsyPartnerOrders(input: $input) {
      dryRun
      parsedRows
      codedRows
      newConversions
      updatedConversions
      unchangedConversions
      beforeStart
      unmatchedCodes { code orders }
      review { externalOrderId partnerId partnerName reason }
      perPartner { partnerId partnerName newCount newBase newCommission }
      verifiedAgainstSync
      missingCommissionRule
    }
  }
`;

type Preview = {
  importEtsyPartnerOrders: {
    dryRun: boolean;
    parsedRows: number;
    codedRows: number;
    newConversions: number;
    updatedConversions: number;
    unchangedConversions: number;
    beforeStart: number;
    unmatchedCodes: { code: string; orders: number }[];
    review: {
      externalOrderId: string;
      partnerId: string;
      partnerName: string;
      reason: string;
    }[];
    perPartner: {
      partnerId: string;
      partnerName: string;
      newCount: number;
      newBase: string;
      newCommission: string;
    }[];
    verifiedAgainstSync: number;
    missingCommissionRule: boolean;
  };
};

const code = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

describe("importEtsyPartnerOrders", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** Partners on, a program with a flat 15% rule, Jane with code JANE10, and receipt 1006 synced as partially refunded */
  const seed = async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.15)",
      [ORG, programId],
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
      `insert into channel_order (organization_id, provider, external_id, status, placed_at, metadata)
       values ($1, 'etsy', '1006', 'paid', '2026-11-22T12:00:00Z', '{"currency":"USD","etsyStatus":"Partially Refunded"}')`,
      [ORG],
    );

    return { programId, partnerId };
  };

  const importOrders = (
    programId: string,
    { dryRun = false, files = [ETSY_ORDERS_WITH_BUYERS], client = asOwner() } = {},
  ) =>
    client.execute<Preview>(IMPORT, {
      input: { organizationId: ORG, programId, files, dryRun },
    });

  const count = async (table: string) =>
    Number(
      (await ctx.pool.query(`select count(*) as n from ${table}`)).rows[0]?.n,
    );

  test("a dry run returns the preview and writes nothing", async () => {
    const { programId, partnerId } = await seed();

    const result = await importOrders(programId, { dryRun: true });
    expect(result.errors).toBeUndefined();
    expect(result.data?.importEtsyPartnerOrders).toEqual({
      dryRun: true,
      parsedRows: 6,
      codedRows: 5,
      newConversions: 4,
      updatedConversions: 0,
      unchangedConversions: 0,
      beforeStart: 0,
      unmatchedCodes: [{ code: "OTHER", orders: 1 }],
      review: [
        {
          externalOrderId: "1003",
          partnerId,
          partnerName: "Jane Doe",
          reason: "adjusted",
        },
        {
          externalOrderId: "1006",
          partnerId,
          partnerName: "Jane Doe",
          reason: "refunded",
        },
      ],
      perPartner: [
        {
          partnerId,
          partnerName: "Jane Doe",
          newCount: 4,
          newBase: "72.00",
          newCommission: "10.80",
        },
      ],
      verifiedAgainstSync: 1,
      missingCommissionRule: false,
    });
    expect(await count("conversion")).toBe(0);
    expect(await count("commission")).toBe(0);
  });

  test("an import records conversions and pending commissions; importing again changes nothing", async () => {
    const { programId } = await seed();

    const first = await importOrders(programId);
    expect(first.errors).toBeUndefined();
    expect(first.data?.importEtsyPartnerOrders.newConversions).toBe(4);

    const { rows } = await ctx.pool.query(
      `select v.external_order_id, v.state, v.review_reason, v.base_amount, c.status, c.amount, c.hold_until::text
         from conversion v left join commission c on c.conversion_id = v.id
        order by v.external_order_id`,
    );
    expect(rows).toEqual([
      { external_order_id: "1001", state: "counted", review_reason: null, base_amount: "27.00", status: "pending", amount: "4.05", hold_until: "2026-12-01" },
      { external_order_id: "1002", state: "counted", review_reason: null, base_amount: "45.00", status: "pending", amount: "6.75", hold_until: "2026-12-20" },
      { external_order_id: "1003", state: "review", review_reason: "adjusted", base_amount: "18.00", status: null, amount: null, hold_until: null },
      { external_order_id: "1006", state: "review", review_reason: "refunded", base_amount: "54.00", status: null, amount: null, hold_until: null },
    ]);

    const second = await importOrders(programId);
    expect(second.data?.importEtsyPartnerOrders).toMatchObject({
      newConversions: 0,
      updatedConversions: 0,
      unchangedConversions: 4,
      unmatchedCodes: [{ code: "OTHER", orders: 1 }],
    });
    expect(await count("conversion")).toBe(4);
    expect(await count("commission")).toBe(2);
  });

  test("two overlapping files count each order once", async () => {
    const { programId } = await seed();
    const [header, ...lines] = ETSY_ORDERS_WITH_BUYERS.trim().split("\n");
    const firstHalf = [header, ...lines.slice(0, 4)].join("\n");
    const secondHalf = [header, ...lines.slice(2)].join("\n");

    const result = await importOrders(programId, {
      files: [firstHalf, secondHalf],
    });
    expect(result.data?.importEtsyPartnerOrders).toMatchObject({
      codedRows: 5,
      newConversions: 4,
      unmatchedCodes: [{ code: "OTHER", orders: 1 }],
    });
    expect(await count("conversion")).toBe(4);
  });

  test("more than 10 MB in total is refused", async () => {
    const { programId } = await seed();
    const big = "x".repeat(10 * 1024 * 1024 + 1);

    const result = await importOrders(programId, { files: [big] });
    expect(code(result)).toBe("PAYLOAD_TOO_LARGE");
    expect(result.errors?.[0]?.message).toBe(
      "These files are larger than 10 MB in total. Import fewer exports at a time",
    );
  });

  test("a file that is not an Etsy Orders export is refused in plain words", async () => {
    const { programId } = await seed();

    const result = await importOrders(programId, {
      files: ["Sale Date,Order ID\n11/01/26,1"],
    });
    expect(code(result)).toBe("INVALID_FILE");
    expect(result.errors?.[0]?.message).toContain("Not an Etsy Orders export");
  });

  test("a member is refused", async () => {
    const { programId } = await seed();

    const result = await importOrders(programId, { client: asMember() });
    expect(result.errors).toBeDefined();
    expect(result.data?.importEtsyPartnerOrders ?? null).toBeNull();
    expect(await count("conversion")).toBe(0);
  });

  test("another workspace's owner is refused", async () => {
    const { programId } = await seed();

    const result = await importOrders(programId, {
      client: ctx.graphqlAs(owner, ["org-elsewhere"]),
    });
    expect(result.errors).toBeDefined();
    expect(await count("conversion")).toBe(0);
  });

  test("with Partners off the import is refused", async () => {
    const { programId } = await seed();
    await setModule(ctx.db, ORG, "partners", false);

    const result = await importOrders(programId);
    expect(code(result)).toBe("MODULE_DISABLED");
    expect(await count("conversion")).toBe(0);
  });

  test("a program without a commission rule says so", async () => {
    const { programId } = await seed();
    await ctx.pool.query("delete from commission_rule");

    const result = await importOrders(programId, { dryRun: true });
    expect(result.data?.importEtsyPartnerOrders).toMatchObject({
      newConversions: 4,
      missingCommissionRule: true,
      perPartner: [expect.objectContaining({ newCommission: "0.00" })],
    });
  });

  test("buyer names and addresses are never returned or stored", async () => {
    const { programId } = await seed();

    const result = await importOrders(programId);
    expect(result.errors).toBeUndefined();
    const stored = JSON.stringify(
      (await ctx.pool.query("select * from conversion")).rows,
    );
    const served = JSON.stringify(result);

    for (const detail of BUYER_DETAILS) {
      expect(served).not.toContain(detail);
      expect(stored).not.toContain(detail);
    }
    // Buyer user ids serve only the self-referral check
    expect(stored).not.toContain('"b1"');
    expect(served).not.toContain('"b1"');
  });
});
