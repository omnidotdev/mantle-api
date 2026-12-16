import { describe, expect, test } from "bun:test";
import { useGrafast } from "grafast/envelop";
import { createYoga } from "graphql-yoga";
import { createWithPgClient } from "postgraphile/adaptors/pg";

import { createApiKey, revokeApiKey } from "lib/apiKeys";
import authenticationPlugin, {
  authenticateRequest,
} from "lib/graphql/plugins/authentication.plugin";
import { providers } from "lib/providers";
import { seedVariants } from "test/factories/channelOrderFixture";
import { setupTestContext } from "test/setup/testContext";

/**
 * Workspace API keys on GraphQL, through the real authentication plugin: a
 * key reads and writes its own workspace only, and only the fields its scopes
 * grant
 */

const ORG = "org-key-owner";
const OTHER_ORG = "org-key-other";
const PEPPER = process.env.API_KEY_PEPPER ?? "";

const FULFILLMENT_SCOPES = [
  "orders:read",
  "orders:write",
  "catalog:read",
  "channels:read",
  "partners:read",
];

type Body<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
};

describe("workspace API keys on GraphQL", () => {
  const ctx = setupTestContext();

  /** The server's GraphQL pipeline: the authentication plugin, then Grafast */
  const send = async <T>(
    key: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Body<T>> => {
    const { pool, db } = globalThis.__TEST_DATABASE__;
    const yoga = createYoga({
      schema: globalThis.__TEST_SCHEMA__,
      plugins: [authenticationPlugin, useGrafast()],
      context: async ({ request }) => ({
        request,
        db,
        withPgClient: createWithPgClient({ pool }),
        pgSubscriber: null,
      }),
    });
    const res = await yoga.fetch("http://localhost:4001/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    return (await res.json()) as Body<T>;
  };

  const mint = async (scopes: string[], org = ORG) =>
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    createApiKey(ctx.db as any, PEPPER, {
      organizationId: org,
      name: "Fulfillment",
      scopes,
    });

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedOrder = async (org = ORG) => {
    const variants = await seedVariants(ctx.pool, org, [`SKU-${org}`]);
    const order = await one(
      `insert into channel_order (organization_id, provider, external_id, status, shipping_address, placed_at)
       values ($1, 'manual', $2, 'paid', $3, now()) returning id`,
      [org, `ext-${org}`, JSON.stringify({ name: "Ada Buyer", zip: "55401" })],
    );
    await ctx.pool.query(
      `insert into channel_order_line (channel_order_id, external_id, sku, product_variant_id, quantity, unit_price)
       values ($1, 'line-1', $2, $3, 1, 10)`,
      [order, `SKU-${org}`, variants[`SKU-${org}`]],
    );

    return order;
  };

  const ORDERS = /* GraphQL */ `
    {
      channelOrders {
        nodes {
          rowId
          organizationId
          shippingAddress
          channelOrderLines { nodes { sku productVariant { sku supplierFileId product { name } } } }
        }
      }
    }
  `;

  type Orders = {
    channelOrders: {
      nodes: Array<{
        rowId: string;
        organizationId: string;
        shippingAddress: { name: string } | null;
        channelOrderLines: {
          nodes: Array<{
            sku: string;
            productVariant: { sku: string; supplierFileId: string } | null;
          }>;
        };
      }>;
    };
  };

  test("a key reads its own workspace's orders, addresses and variants only", async () => {
    const own = await seedOrder();
    await seedOrder(OTHER_ORG);
    const { secret } = await mint(FULFILLMENT_SCOPES);

    const body = await send<Orders>(secret, ORDERS);

    expect(body.errors).toBeUndefined();
    expect(body.data?.channelOrders.nodes).toHaveLength(1);
    const [order] = body.data!.channelOrders.nodes;
    expect(order).toMatchObject({
      rowId: own,
      organizationId: ORG,
      shippingAddress: { name: "Ada Buyer" },
    });
    expect(order!.channelOrderLines.nodes[0]?.productVariant).toMatchObject({
      sku: `SKU-${ORG}`,
      supplierFileId: `slant-SKU-${ORG}`,
    });
  });

  test("a key cannot reach another workspace's order by id", async () => {
    const other = await seedOrder(OTHER_ORG);
    const { secret } = await mint(FULFILLMENT_SCOPES);

    const body = await send<{ channelOrder: unknown }>(
      secret,
      "query ($id: UUID!) { channelOrder(rowId: $id) { rowId } }",
      { id: other },
    );

    expect(body.errors).toBeUndefined();
    expect(body.data?.channelOrder).toBeNull();
  });

  test("a field outside the key's scopes refuses the whole operation", async () => {
    await seedOrder();
    const { secret } = await mint(["orders:read"]);

    const body = await send<Orders>(secret, ORDERS);

    expect(body.data).toBeUndefined();
    expect(body.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(body.errors?.[0]?.message).toContain("ChannelOrderLine.productVariant");
  });

  test("a refused field cannot hide in a fragment", async () => {
    const { secret } = await mint(["orders:read"]);

    const body = await send(
      secret,
      `{ channelOrders { nodes { ...Line } } }
       fragment Line on ChannelOrder { channelOrderLines { nodes { productVariant { sku } } } }`,
    );

    expect(body.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });

  test("a key cannot filter on what its scopes do not read", async () => {
    const { secret } = await mint(["partners:read"]);

    const inline = await send(
      secret,
      `{ partners(filter: { person: { firstName: { equalTo: "Audrey" } } }) { totalCount } }`,
    );
    const viaVariable = await send(
      secret,
      "query ($f: PartnerFilter) { partners(filter: $f) { totalCount } }",
      { f: { person: { firstName: { equalTo: "Audrey" } } } },
    );

    expect(inline.errors?.[0]?.message).toContain("PersonFilter");
    expect(viaVariable.errors?.[0]?.message).toContain("PersonFilter");
  });

  test("a key reaches nothing ungranted: people, keys, introspection, other mutations", async () => {
    const { secret } = await mint(FULFILLMENT_SCOPES);

    for (const query of [
      "{ people { totalCount } }",
      "{ apiKeys { nodes { rowId } } }",
      "{ __schema { queryType { name } } }",
      `mutation { createApiKey(input: { organizationId: "${ORG}", name: "x", scopes: ["orders:read"] }) { secret } }`,
      `mutation { createPerson(input: { person: { organizationId: "${ORG}", firstName: "x" } }) { person { rowId } } }`,
    ]) {
      const body = await send(secret, query);
      expect(body.data).toBeUndefined();
      expect(body.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    }
    expect(
      (await ctx.pool.query("select 1 from api_key")).rowCount,
    ).toBe(1);
  });

  test("a people:read key reaches nothing on GraphQL", async () => {
    const { secret } = await mint(["people:read"]);

    const body = await send(secret, "{ channelOrders { totalCount } }");

    expect(body.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });

  test("a revoked or unknown key is anonymous", async () => {
    await seedOrder();
    const { rowId, secret } = await mint(FULFILLMENT_SCOPES);
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await revokeApiKey(ctx.db as any, rowId);

    for (const key of [secret, `mk_${"A".repeat(43)}`]) {
      const body = await send<{ channelOrders: { totalCount: number } }>(
        key,
        "{ channelOrders { totalCount } }",
      );
      expect(body.data?.channelOrders.totalCount).toBe(0);
    }
  });

  test("a key reads its workspace's channel connections", async () => {
    await ctx.pool.query(
      "insert into channel_connection (organization_id, provider, external_shop_id, credentials) values ($1, 'etsy', '1', '{}'), ($2, 'etsy', '2', '{}')",
      [ORG, OTHER_ORG],
    );
    const { secret } = await mint(["channels:read"]);

    const body = await send<{
      channelConnections: { nodes: Array<{ provider: string; status: string }> };
    }>(secret, "{ channelConnections { nodes { provider status } } }");

    expect(body.errors).toBeUndefined();
    expect(body.data?.channelConnections.nodes).toHaveLength(1);
  });

  test("an orders:write key creates and cancels manual orders, Warden aside", async () => {
    await seedVariants(ctx.pool, ORG, ["KEY-LEO-GLD"]);
    const { secret } = await mint(["orders:read", "orders:write"]);
    // An enforcing Warden that denies everyone: a key is not its subject
    process.env.WARDEN_ENFORCE = "true";
    providers.authz = {
      checkPermission: async () => false,
    } as unknown as typeof providers.authz;

    const created = await send<{
      createManualOrder: { channelOrder: { rowId: string; status: string } };
    }>(
      secret,
      `mutation ($input: CreateManualOrderInput!) {
        createManualOrder(input: $input) { channelOrder { rowId status } }
      }`,
      {
        input: {
          organizationId: ORG,
          lines: [{ sku: "KEY-LEO-GLD", quantity: 1 }],
          shippingAddress: {
            name: "Ada Buyer",
            lines: ["1 Main St"],
            city: "Minneapolis",
            zip: "55401",
            country: "US",
          },
        },
      },
    );
    expect(created.errors).toBeUndefined();
    const id = created.data!.createManualOrder.channelOrder.rowId;

    const cancelled = await send<{
      cancelManualOrder: { channelOrder: { status: string } };
    }>(
      secret,
      `mutation ($input: CancelManualOrderInput!) {
        cancelManualOrder(input: $input) { channelOrder { status } }
      }`,
      { input: { channelOrderId: id } },
    );
    expect(cancelled.errors).toBeUndefined();
    expect(cancelled.data?.cancelManualOrder.channelOrder.status).toBe(
      "cancelled",
    );
  });

  test("an orders:write key cannot write into another workspace", async () => {
    await seedVariants(ctx.pool, OTHER_ORG, ["KEY-LEO-GLD"]);
    const { secret } = await mint(["orders:read", "orders:write"]);

    const body = await send(
      secret,
      `mutation ($input: CreateManualOrderInput!) {
        createManualOrder(input: $input) { channelOrder { rowId } }
      }`,
      {
        input: {
          organizationId: OTHER_ORG,
          lines: [{ sku: "KEY-LEO-GLD", quantity: 1 }],
          shippingAddress: {
            name: "Ada Buyer",
            lines: ["1 Main St"],
            city: "Minneapolis",
            zip: "55401",
            country: "US",
          },
        },
      },
    );

    expect(body.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
    expect(
      (await ctx.pool.query("select 1 from channel_order")).rowCount,
    ).toBe(0);
  });

  test("a partners:read key reads programs, partners, statements and alerts", async () => {
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    const personId = await one(
      "insert into person (organization_id, first_name) values ($1, 'Audrey') returning id",
      [ORG],
    );
    await one(
      "insert into partner (organization_id, program_id, person_id) values ($1, $2, $3) returning id",
      [ORG, programId, personId],
    );
    const { secret } = await mint(["partners:read"]);

    const body = await send<{
      partnerPrograms: { nodes: Array<{ id: string }> };
      partners: { nodes: Array<{ id: string }> };
      partnerStatements: unknown[];
    }>(
      secret,
      `query ($org: String!, $program: UUID!) {
        partnerPrograms(filter: { organizationId: { equalTo: $org } }) { nodes { id: rowId name } }
        partners(filter: { organizationId: { equalTo: $org } }) {
          nodes { id: rowId status referralCodes { nodes { code active } } }
        }
        partnerImportStatus(organizationId: $org) { lastImportAt unimportedCouponOrders }
        partnerCodeAlerts(organizationId: $org) {
          couponsToTurnOff { code }
          codesUsedAfterEnd { code }
        }
        partnerStatements(organizationId: $org, programId: $program) { partnerId owed }
      }`,
      { org: ORG, program: programId },
    );

    expect(body.errors).toBeUndefined();
    expect(body.data?.partnerPrograms.nodes).toHaveLength(1);
    expect(body.data?.partners.nodes).toHaveLength(1);

    const elsewhere = await send(
      secret,
      `{ partnerImportStatus(organizationId: "${OTHER_ORG}") { lastImportAt } }`,
    );
    expect(elsewhere.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
  });

  test("routes outside GraphQL treat a key as anonymous", async () => {
    const { secret } = await mint(FULFILLMENT_SCOPES);

    const caller = await authenticateRequest(
      new Request("http://localhost/v1/print-files", {
        headers: { authorization: `Bearer ${secret}` },
      }),
    );

    expect(caller.observer).toBeNull();
    expect(caller.organizationIds).toEqual([]);
  });
});
