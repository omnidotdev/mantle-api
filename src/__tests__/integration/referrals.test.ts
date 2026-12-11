import { describe, expect, test } from "bun:test";

import { setupTestContext } from "test/setup/testContext";

const ORG = "org-referrals";
const OTHER_ORG = "org-referrals-other";
const member = { id: "user-referrals", name: "Member" };

const CREATE_PERSON = /* GraphQL */ `
  mutation CreatePerson($input: CreatePersonInput!) {
    createPerson(input: $input) {
      person {
        rowId
        referredById
      }
    }
  }
`;

const UPDATE_PERSON = /* GraphQL */ `
  mutation UpdatePerson($rowId: UUID!, $patch: PersonPatch!) {
    updatePerson(input: { rowId: $rowId, patch: $patch }) {
      person {
        referredById
      }
    }
  }
`;

const PERSON = /* GraphQL */ `
  query Person($rowId: UUID!) {
    person(rowId: $rowId) {
      referredById
      referredBy {
        firstName
      }
      peopleByReferredById {
        nodes {
          firstName
        }
      }
    }
  }
`;

describe("referrals", () => {
  const ctx = setupTestContext();
  const asMember = (orgs = [ORG]) =>
    ctx.graphqlAs(
      member,
      orgs,
      orgs.map(() => "member"),
    );

  const create = async (
    firstName: string,
    referredById?: string,
    orgs = [ORG],
    organizationId = ORG,
  ) =>
    asMember(orgs).execute<{
      createPerson?: { person?: { rowId: string; referredById: string | null } };
    }>(CREATE_PERSON, {
      input: { person: { organizationId, firstName, referredById } },
    });

  const rowIdOf = async (firstName: string, referredById?: string) => {
    const result = await create(firstName, referredById);
    expect(result.errors).toBeUndefined();
    const rowId = result.data?.createPerson?.person?.rowId;
    if (!rowId) throw new Error(`no person created for ${firstName}`);
    return rowId;
  };

  test("a contact records who referred them, both ways", async () => {
    const ada = await rowIdOf("Ada");
    const ben = await rowIdOf("Ben", ada);

    const result = await asMember().execute<{
      person: {
        referredBy: { firstName: string } | null;
        peopleByReferredById: { nodes: { firstName: string }[] };
      };
    }>(PERSON, { rowId: ada });
    expect(result.data?.person.peopleByReferredById.nodes).toEqual([
      { firstName: "Ben" },
    ]);

    const referred = await asMember().execute<{
      person: { referredBy: { firstName: string } | null };
    }>(PERSON, { rowId: ben });
    expect(referred.data?.person.referredBy).toEqual({ firstName: "Ada" });
  });

  test("deleting the referrer clears the link and keeps the contact", async () => {
    const ada = await rowIdOf("Ada");
    const ben = await rowIdOf("Ben", ada);

    await ctx.pool.query("delete from person where id = $1", [ada]);

    const result = await asMember().execute<{
      person: { referredById: string | null } | null;
    }>(PERSON, { rowId: ben });
    expect(result.data?.person?.referredById).toBeNull();
  });

  test("a contact cannot refer themselves", async () => {
    const ada = await rowIdOf("Ada");
    const result = await asMember().execute(UPDATE_PERSON, {
      rowId: ada,
      patch: { referredById: ada },
    });
    expect(result.errors?.length).toBeGreaterThan(0);
  });

  test("a referrer from another workspace is refused", async () => {
    // A caller in both workspaces still cannot link one to the other
    const outsider = await create(
      "Outsider",
      undefined,
      [ORG, OTHER_ORG],
      OTHER_ORG,
    );
    const outsiderId = outsider.data?.createPerson?.person?.rowId;
    expect(outsiderId).toBeString();

    const onCreate = await create("Ben", outsiderId, [ORG, OTHER_ORG]);
    expect(onCreate.errors?.length).toBeGreaterThan(0);
    expect(onCreate.data?.createPerson?.person).toBeFalsy();

    const ben = await rowIdOf("Ben");
    const onUpdate = await asMember([ORG, OTHER_ORG]).execute(UPDATE_PERSON, {
      rowId: ben,
      patch: { referredById: outsiderId },
    });
    expect(onUpdate.errors?.length).toBeGreaterThan(0);
    const { rows } = await ctx.pool.query(
      "select referred_by_id from person where id = $1",
      [ben],
    );
    expect(rows[0]?.referred_by_id).toBeNull();
  });
});
