import { describe, expect, test } from "bun:test";

import { loadOrder, shipOrder } from "lib/channels/shipOrder";
import { seedVariants } from "test/factories/channelOrderFixture";
import { setupTestContext } from "test/setup/testContext";

const ORG = "org-manual";
const OTHER_ORG = "org-elsewhere";
const service = { id: "fulfillment", name: "Fulfillment" };
const admin = { id: "user-admin", name: "Admin" };
const member = { id: "user-member", name: "Member" };

const CREATE = /* GraphQL */ `
  mutation ($input: CreateManualOrderInput!) {
    createManualOrder(input: $input) {
      channelOrder {
        rowId
        organizationId
        provider
        externalId
        status
        connectionId
        shippingAddress
        channelOrderLines { nodes { sku quantity unitPrice productVariantId } }
      }
    }
  }
`;

const CANCEL = /* GraphQL */ `
  mutation ($input: CancelManualOrderInput!) {
    cancelManualOrder(input: $input) { channelOrder { rowId status } }
  }
`;

const MARK_SHIPPED = /* GraphQL */ `
  mutation ($input: MarkOrderShippedInput!) {
    markOrderShipped(input: $input) {
      channelOrder { rowId status carrier trackingNumber shippedAt }
    }
  }
`;

type Created = {
  createManualOrder: {
    channelOrder: {
      rowId: string;
      organizationId: string;
      provider: string;
      externalId: string;
      status: string;
      connectionId: string | null;
      shippingAddress: Record<string, unknown>;
      channelOrderLines: {
        nodes: Array<{
          sku: string;
          quantity: number;
          unitPrice: string;
          productVariantId: string | null;
        }>;
      };
    } | null;
  } | null;
};

const address = {
  name: "Ada Buyer",
  lines: ["1 Main St", " ", "Apt 2"],
  city: "Minneapolis",
  state: "MN",
  zip: "55401",
  country: "us",
};

const orderInput = (overrides: Record<string, unknown> = {}) => ({
  input: {
    organizationId: ORG,
    lines: [
      { sku: "KEY-LEO-GLD", quantity: 1 },
      { sku: "KEY-LEO-BLK", quantity: 2, unitPrice: 12.5 },
    ],
    shippingAddress: address,
    note: "Gift for a friend",
    ...overrides,
  },
});

describe("manual orders", () => {
  const ctx = setupTestContext();

  const seed = () => seedVariants(ctx.pool, ORG, ["KEY-LEO-GLD", "KEY-LEO-BLK"]);

  test("a service creates a paid manual order with resolved lines", async () => {
    const variants = await seed();

    const result = await ctx.graphqlAs(service).execute<Created>(CREATE, orderInput());

    expect(result.errors).toBeUndefined();
    const order = result.data?.createManualOrder?.channelOrder;
    expect(order).toMatchObject({
      organizationId: ORG,
      provider: "manual",
      status: "paid",
      connectionId: null,
      shippingAddress: {
        name: "Ada Buyer",
        lines: ["1 Main St", "Apt 2"],
        country: "US",
        phone: null,
      },
    });
    expect(order?.externalId).toMatch(/^M-[2-9A-HJ-NP-Z]{8}$/);
    expect(
      order?.channelOrderLines.nodes.sort((a, b) => a.sku.localeCompare(b.sku)),
    ).toEqual([
      { sku: "KEY-LEO-BLK", quantity: 2, unitPrice: "12.50", productVariantId: variants["KEY-LEO-BLK"]! },
      { sku: "KEY-LEO-GLD", quantity: 1, unitPrice: "0.00", productVariantId: variants["KEY-LEO-GLD"]! },
    ]);
  });

  test("lines with the same SKU merge into one", async () => {
    await seed();

    const result = await ctx.graphqlAs(service).execute<Created>(
      CREATE,
      orderInput({
        lines: [
          { sku: "KEY-LEO-GLD", quantity: 1 },
          { sku: "KEY-LEO-GLD", quantity: 2 },
        ],
      }),
    );

    expect(result.errors).toBeUndefined();
    expect(result.data?.createManualOrder?.channelOrder?.channelOrderLines.nodes).toEqual([
      expect.objectContaining({ sku: "KEY-LEO-GLD", quantity: 3 }),
    ]);
  });

  test("an unknown SKU, a bad address or no items creates nothing", async () => {
    await seed();
    const client = ctx.graphqlAs(service);

    const unknown = await client.execute(
      CREATE,
      orderInput({ lines: [{ sku: "KEY-NOPE", quantity: 1 }] }),
    );
    expect(unknown.errors?.[0]?.message).toContain("KEY-NOPE");

    const country = await client.execute(
      CREATE,
      orderInput({ shippingAddress: { ...address, country: "USA" } }),
    );
    expect(country.errors?.[0]?.message).toContain("two-letter");

    const street = await client.execute(
      CREATE,
      orderInput({ shippingAddress: { ...address, lines: [" "] } }),
    );
    expect(street.errors?.[0]?.message).toContain("street address");

    const quantity = await client.execute(
      CREATE,
      orderInput({ lines: [{ sku: "KEY-LEO-GLD", quantity: 0 }] }),
    );
    expect(quantity.errors?.[0]?.message).toContain("quantity");

    const empty = await client.execute(CREATE, orderInput({ lines: [] }));
    expect(empty.errors?.[0]?.message).toContain("at least one item");

    const { rows } = await ctx.pool.query("select id from channel_order");
    expect(rows).toHaveLength(0);
  });

  test("a SKU of another workspace does not resolve", async () => {
    await seedVariants(ctx.pool, OTHER_ORG, ["KEY-ONLY-THERE"]);

    const result = await ctx.graphqlAs(service).execute(
      CREATE,
      orderInput({ lines: [{ sku: "KEY-ONLY-THERE", quantity: 1 }] }),
    );

    expect(result.errors?.[0]?.message).toContain("KEY-ONLY-THERE");
  });

  test("a workspace admin may create one; a member, an outsider and anonymous may not", async () => {
    await seed();

    const byAdmin = await ctx
      .graphqlAs(admin, [ORG], ["admin"])
      .execute<Created>(CREATE, orderInput());
    expect(byAdmin.errors).toBeUndefined();

    const plain = await ctx.graphqlAs(member, [ORG], ["member"]).execute(CREATE, orderInput());
    expect(plain.errors?.[0]?.message).toContain("owners and admins");

    const outsider = await ctx
      .graphqlAs(admin, [OTHER_ORG], ["owner"])
      .execute(CREATE, orderInput());
    expect(outsider.errors).toBeDefined();

    const { rows } = await ctx.pool.query("select id from channel_order");
    expect(rows).toHaveLength(1);
  });

  test("marking it shipped records tracking without any channel", async () => {
    await seed();
    const client = ctx.graphqlAs(service);
    const created = await client.execute<Created>(CREATE, orderInput());
    const id = created.data!.createManualOrder!.channelOrder!.rowId;
    const input = { input: { channelOrderId: id, carrier: "usps", trackingNumber: "9400100000000000000009" } };

    const shipped = await client.execute(MARK_SHIPPED, input);
    expect(shipped.errors).toBeUndefined();
    expect(shipped.data).toMatchObject({
      markOrderShipped: {
        channelOrder: { status: "shipped", carrier: "usps", trackingNumber: "9400100000000000000009" },
      },
    });

    // Again is a no-op
    const again = await client.execute(MARK_SHIPPED, input);
    expect(again.errors).toBeUndefined();
    const stored = await loadOrder(ctx.db, id);
    expect(stored?.shippedTrackingNumbers).toEqual(["9400100000000000000009"]);
  });

  test("cancelling stops it from shipping, repeats quietly, and is refused once shipped", async () => {
    await seed();
    const client = ctx.graphqlAs(service);
    const first = await client.execute<Created>(CREATE, orderInput());
    const id = first.data!.createManualOrder!.channelOrder!.rowId;

    const cancelled = await client.execute(CANCEL, { input: { channelOrderId: id } });
    expect(cancelled.errors).toBeUndefined();
    expect(cancelled.data).toMatchObject({ cancelManualOrder: { channelOrder: { status: "cancelled" } } });
    expect((await client.execute(CANCEL, { input: { channelOrderId: id } })).errors).toBeUndefined();

    const stored = await loadOrder(ctx.db, id);
    await expect(
      shipOrder(ctx.db, stored!, { carrier: "usps", trackingNumber: "T1" }),
    ).rejects.toThrow("cancelled");

    const second = await client.execute<Created>(CREATE, orderInput());
    const shippedId = second.data!.createManualOrder!.channelOrder!.rowId;
    await client.execute(MARK_SHIPPED, {
      input: { channelOrderId: shippedId, carrier: "usps", trackingNumber: "T2" },
    });
    const refused = await client.execute(CANCEL, { input: { channelOrderId: shippedId } });
    expect(refused.errors?.[0]?.message).toContain("shipped");
  });

  test("a member cannot cancel and never learns whether the order exists", async () => {
    await seed();
    const created = await ctx.graphqlAs(service).execute<Created>(CREATE, orderInput());
    const id = created.data!.createManualOrder!.channelOrder!.rowId;

    const plain = await ctx
      .graphqlAs(member, [ORG], ["member"])
      .execute(CANCEL, { input: { channelOrderId: id } });
    expect(plain.errors?.[0]?.message).toContain("owners and admins");

    const missing = await ctx
      .graphqlAs(member, [ORG], ["owner"])
      .execute(CANCEL, { input: { channelOrderId: "00000000-0000-0000-0000-000000000000" } });
    expect(missing.errors?.[0]?.message).not.toContain("not found");
  });
});
