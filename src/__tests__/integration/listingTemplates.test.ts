import { describe, expect, test } from "bun:test";

import { deleteOrganizationData } from "lib/idp/deleteOrganizationData";
import { setupTestContext } from "test/setup/testContext";

/**
 * Listing templates over GraphQL: a workspace manages its own templates, a
 * product can only use a template from its own workspace, the rendered copy
 * is readable on the product, and a deleted workspace's templates go with it
 */

const ORG_A = "org-a";
const ORG_B = "org-b";
const memberA = { id: "user-a", name: "A" };
const memberB = { id: "user-b", name: "B" };

const TEMPLATE = {
  name: "Zodiac keychain",
  description: "{{description}}\n\nA {{ sign }} keychain, printed to order.",
  tags: ["{{sign}} gift", "keychain"],
};

describe("listing templates", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedTemplate = (org: string) =>
    one(
      "insert into listing_template (organization_id, name, description, tags) values ($1, $2, $3, $4) returning id",
      [org, TEMPLATE.name, TEMPLATE.description, JSON.stringify(TEMPLATE.tags)],
    );

  test("a member creates a template and renders a product's listing from it", async () => {
    const asA = ctx.graphqlAs(memberA, [ORG_A]);

    const created = await asA.execute<{
      createListingTemplate: { listingTemplate: { rowId: string } };
    }>(
      `mutation ($input: CreateListingTemplateInput!) {
        createListingTemplate(input: $input) { listingTemplate { rowId } }
      }`,
      { input: { listingTemplate: { organizationId: ORG_A, ...TEMPLATE } } },
    );
    expect(created.errors).toBeUndefined();
    const templateId = created.data!.createListingTemplate.listingTemplate.rowId;

    const product = await asA.execute<{
      createProduct: { product: { renderedListingDescription: string | null } };
    }>(
      `mutation ($input: CreateProductInput!) {
        createProduct(input: $input) { product { renderedListingDescription } }
      }`,
      {
        input: {
          product: {
            organizationId: ORG_A,
            name: "Leo Keychain",
            description: "Roar into the season.",
            listingTemplateId: templateId,
            templateFields: { sign: "Leo" },
          },
        },
      },
    );
    expect(product.errors).toBeUndefined();
    expect(product.data?.createProduct.product.renderedListingDescription).toBe(
      "Roar into the season.\n\nA Leo keychain, printed to order.",
    );
  });

  test("the rendered description is null while the product leaves a placeholder unfilled", async () => {
    const template = await seedTemplate(ORG_A);
    await one(
      "insert into product (organization_id, name, description, listing_template_id) values ($1, 'Leo Keychain', 'Intro', $2) returning id",
      [ORG_A, template],
    );

    const result = await ctx
      .graphqlAs(memberA, [ORG_A])
      .execute<{
        products: { nodes: Array<{ renderedListingDescription: string | null }> };
      }>("{ products { nodes { renderedListingDescription } } }");
    expect(result.errors).toBeUndefined();
    expect(result.data?.products.nodes).toEqual([
      { renderedListingDescription: null },
    ]);
  });

  test("a product cannot use another workspace's template", async () => {
    const foreign = await seedTemplate(ORG_A);
    const own = await one(
      "insert into product (organization_id, name) values ($1, 'Mine') returning id",
      [ORG_B],
    );
    const asB = ctx.graphqlAs(memberB, [ORG_B]);

    const patched = await asB.execute(
      `mutation ($input: UpdateProductInput!) { updateProduct(input: $input) { clientMutationId } }`,
      { input: { rowId: own, patch: { listingTemplateId: foreign } } },
    );
    expect(patched.errors).toBeDefined();

    const created = await asB.execute(
      `mutation ($input: CreateProductInput!) { createProduct(input: $input) { clientMutationId } }`,
      {
        input: {
          product: {
            organizationId: ORG_B,
            name: "Copycat",
            listingTemplateId: foreign,
          },
        },
      },
    );
    expect(created.errors).toBeDefined();

    const { rows } = await ctx.pool.query(
      "select count(*)::int as n from product where listing_template_id = $1",
      [foreign],
    );
    expect(rows[0]?.n).toBe(0);
  });

  test("a template name is unique per workspace", async () => {
    await seedTemplate(ORG_A);
    await seedTemplate(ORG_B);

    await expect(seedTemplate(ORG_A)).rejects.toThrow();
  });

  test("template tags must be a list of strings", async () => {
    await expect(
      one(
        "insert into listing_template (organization_id, name, description, tags) values ($1, 'Bad', 'x', '[1]') returning id",
        [ORG_A],
      ),
    ).rejects.toThrow();
  });

  test("deleting a workspace deletes its templates and keeps others'", async () => {
    await seedTemplate(ORG_A);
    await seedTemplate(ORG_B);

    const counts = await deleteOrganizationData(ORG_A, ctx.db);
    expect(counts.listingTemplates).toBe(1);

    const { rows } = await ctx.pool.query<{ organization_id: string }>(
      "select organization_id from listing_template",
    );
    expect(rows.map((row) => row.organization_id)).toEqual([ORG_B]);
  });
});
