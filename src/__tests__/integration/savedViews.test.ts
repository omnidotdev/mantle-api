import { describe, expect, test } from "bun:test";

import { setupTestContext } from "test/setup/testContext";

const ORG = "org-saved-views";
const member = { id: "user-sv-member", name: "Member" };

const CREATE_VIEW = /* GraphQL */ `
  mutation CreateSavedView($input: CreateSavedViewInput!) {
    createSavedView(input: $input) {
      savedView {
        rowId
        name
        entity
        filters
      }
    }
  }
`;

const VIEWS = /* GraphQL */ `
  query Views($organizationId: String!) {
    savedViews(condition: { organizationId: $organizationId }) {
      nodes {
        name
      }
    }
  }
`;

describe("saved views", () => {
  const ctx = setupTestContext();
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const create = (view: Record<string, unknown>) =>
    asMember().execute<{
      createSavedView?: { savedView?: { name: string; filters: unknown } };
    }>(CREATE_VIEW, {
      input: { savedView: { organizationId: ORG, ...view } },
    });

  test("any member saves a view with its filters", async () => {
    const result = await create({
      entity: "person",
      name: "Press",
      filters: { fields: "rel:press", sortBy: "lastName" },
    });

    expect(result.errors).toBeUndefined();
    expect(result.data?.createSavedView?.savedView?.filters).toEqual({
      fields: "rel:press",
      sortBy: "lastName",
    });

    const list = await asMember().execute<{
      savedViews: { nodes: { name: string }[] };
    }>(VIEWS, { organizationId: ORG });
    expect(list.data?.savedViews.nodes.map((v) => v.name)).toEqual(["Press"]);
  });

  test("rejects an unknown record type and a blank name", async () => {
    expect((await create({ entity: "invoice", name: "X" })).errors).toBeDefined();
    expect((await create({ entity: "person", name: "  " })).errors).toBeDefined();
  });

  test("rejects a second view with the same name", async () => {
    expect((await create({ entity: "person", name: "Team" })).errors).toBeUndefined();
    expect((await create({ entity: "person", name: "Team" })).errors).toBeDefined();
  });
});
