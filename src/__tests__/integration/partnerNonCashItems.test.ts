import { beforeEach, describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import { setupTestContext } from "test/setup/testContext";

/**
 * What a partner was given instead of cash (free products, free plan
 * access), kept at retail value for their tax forms: owners and admins add,
 * correct and remove items over the generated CRUD, members only read them,
 * and no one reaches another workspace's partners
 */

const ORG = "org-non-cash";
const OTHER_ORG = "org-non-cash-other";
const owner = { id: "user-non-cash-owner", name: "Owner" };
const member = { id: "user-non-cash-member", name: "Member" };
const outsider = { id: "user-non-cash-outsider", name: "Outsider" };

const ADD = /* GraphQL */ `
  mutation ($item: PartnerNonCashItemInput!) {
    createPartnerNonCashItem(input: { partnerNonCashItem: $item }) {
      partnerNonCashItem { rowId kind description retailValue givenOn note }
    }
  }
`;

const EDIT = /* GraphQL */ `
  mutation ($rowId: UUID!, $patch: PartnerNonCashItemPatch!) {
    updatePartnerNonCashItem(input: { rowId: $rowId, patch: $patch }) {
      partnerNonCashItem { rowId description retailValue }
    }
  }
`;

const REMOVE = /* GraphQL */ `
  mutation ($rowId: UUID!) {
    deletePartnerNonCashItem(input: { rowId: $rowId }) {
      deletedPartnerNonCashItemId
    }
  }
`;

const LIST = /* GraphQL */ `
  query {
    partnerNonCashItems { nodes { rowId description retailValue } }
  }
`;

describe("partner non-cash items", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);
  const asOutsider = () => ctx.graphqlAs(outsider, [OTHER_ORG]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedPartner = async (org: string) => {
    const program = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [org],
    );
    const person = await one(
      "insert into person (organization_id, first_name) values ($1, 'Jane') returning id",
      [org],
    );
    return one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-01-01') returning id",
      [org, program, person],
    );
  };

  let partnerId: string;
  let otherPartnerId: string;

  beforeEach(async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await setModule(ctx.db, OTHER_ORG, "partners", true);
    partnerId = await seedPartner(ORG);
    otherPartnerId = await seedPartner(OTHER_ORG);
  });

  const item = (overrides: Record<string, unknown> = {}) => ({
    organizationId: ORG,
    partnerId,
    kind: "product",
    description: "Starter kit",
    retailValue: "84.00",
    givenOn: "2026-03-02",
    note: "Sent with the welcome box",
    ...overrides,
  });

  test("an owner adds, corrects and removes an item", async () => {
    const added = await asOwner().execute<{
      createPartnerNonCashItem: {
        partnerNonCashItem: { rowId: string; retailValue: string };
      };
    }>(ADD, { item: item() });
    expect(added.errors).toBeUndefined();
    const { rowId } = added.data!.createPartnerNonCashItem.partnerNonCashItem;
    expect(added.data!.createPartnerNonCashItem.partnerNonCashItem).toMatchObject(
      {
        kind: "product",
        description: "Starter kit",
        retailValue: "84.00",
        givenOn: "2026-03-02",
      },
    );

    const edited = await asOwner().execute(EDIT, {
      rowId,
      patch: { description: "Starter kit and refill", retailValue: "96.50" },
    });
    expect(edited.errors).toBeUndefined();
    expect(edited.data).toMatchObject({
      updatePartnerNonCashItem: {
        partnerNonCashItem: { retailValue: "96.50" },
      },
    });

    const listed = await asMember().execute(LIST);
    expect(listed.data).toMatchObject({
      partnerNonCashItems: { nodes: [{ rowId, retailValue: "96.50" }] },
    });

    const removed = await asOwner().execute(REMOVE, { rowId });
    expect(removed.errors).toBeUndefined();
    const left = await ctx.pool.query(
      "select count(*)::int as n from partner_non_cash_item",
    );
    expect(left.rows[0].n).toBe(0);
  });

  test("free plan access is its own kind; anything else is refused", async () => {
    const plan = await asOwner().execute(ADD, {
      item: item({ kind: "plan_access", description: "Pro plan, 12 months" }),
    });
    expect(plan.errors).toBeUndefined();

    for (const bad of [
      { kind: "gift_card" },
      { description: "  " },
      { description: " padded " },
      { retailValue: "0" },
      { retailValue: "-5.00" },
    ]) {
      const refused = await asOwner().execute(ADD, { item: item(bad) });
      expect(refused.errors).toBeDefined();
    }
  });

  test("a member reads items but cannot add, change or remove one", async () => {
    const rowId = await one(
      "insert into partner_non_cash_item (organization_id, partner_id, kind, description, retail_value, given_on) values ($1, $2, 'product', 'Kit', 40, '2026-02-01') returning id",
      [ORG, partnerId],
    );

    expect((await asMember().execute(ADD, { item: item() })).errors).toBeDefined();
    expect(
      (await asMember().execute(EDIT, { rowId, patch: { retailValue: "1.00" } }))
        .errors,
    ).toBeDefined();
    expect((await asMember().execute(REMOVE, { rowId })).errors).toBeDefined();

    const kept = await ctx.pool.query(
      "select retail_value::text from partner_non_cash_item where id = $1",
      [rowId],
    );
    expect(kept.rows).toEqual([{ retail_value: "40.00" }]);
  });

  test("no one adds an item for another workspace's partner, or reads, changes or removes one", async () => {
    // Into this workspace, for a partner of another
    const crossed = await asOwner().execute(ADD, {
      item: item({ partnerId: otherPartnerId }),
    });
    expect(crossed.errors).toBeDefined();

    const rowId = await one(
      "insert into partner_non_cash_item (organization_id, partner_id, kind, description, retail_value, given_on) values ($1, $2, 'product', 'Kit', 40, '2026-02-01') returning id",
      [ORG, partnerId],
    );

    const read = await asOutsider().execute(LIST);
    expect(read.data).toMatchObject({ partnerNonCashItems: { nodes: [] } });
    expect(
      (await asOutsider().execute(EDIT, { rowId, patch: { retailValue: "1.00" } }))
        .errors,
    ).toBeDefined();
    expect((await asOutsider().execute(REMOVE, { rowId })).errors).toBeDefined();

    // The partner is set once
    expect(
      (
        await asOwner().execute(
          /* GraphQL */ `
            mutation ($rowId: UUID!, $partnerId: UUID!) {
              updatePartnerNonCashItem(input: { rowId: $rowId, patch: { partnerId: $partnerId } }) {
                partnerNonCashItem { rowId }
              }
            }
          `,
          { rowId, partnerId: otherPartnerId },
        )
      ).errors,
    ).toBeDefined();
  });

  test("a partner with items cannot be deleted, so their tax record stays", async () => {
    await ctx.pool.query(
      "insert into partner_non_cash_item (organization_id, partner_id, kind, description, retail_value, given_on) values ($1, $2, 'product', 'Kit', 40, '2026-02-01')",
      [ORG, partnerId],
    );
    await expect(
      ctx.pool.query("delete from partner where id = $1", [partnerId]),
    ).rejects.toThrow();
  });
});
