import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { syncOrders } from "lib/channels/orders";
import { ShipOrderError, loadOrder, shipOrder } from "lib/channels/shipOrder";
import {
  fixtureReceipts,
  mockReceipts,
  mockTracking,
  seedEtsyConnection,
} from "test/factories/channelOrderFixture";
import { setupTestContext } from "test/setup/testContext";

const ORG = "org-ship";
const OTHER_ORG = "org-elsewhere";
const service = { id: "fulfillment", name: "Fulfillment" };
const admin = { id: "user-admin", name: "Admin" };
const member = { id: "user-member", name: "Member" };

const MARK_SHIPPED = /* GraphQL */ `
  mutation ($input: MarkOrderShippedInput!) {
    markOrderShipped(input: $input) {
      channelOrder { rowId status carrier trackingNumber shippedAt updatedAt shippingAddress }
    }
  }
`;

type Shipped = {
  markOrderShipped: {
    channelOrder: {
      rowId: string;
      status: string;
      carrier: string | null;
      trackingNumber: string | null;
      shippedAt: string | null;
      updatedAt: string;
      shippingAddress: Record<string, unknown> | null;
    } | null;
  } | null;
};

describe("markOrderShipped", () => {
  const ctx = setupTestContext();
  const previousKey = process.env.ETSY_API_KEY;

  beforeEach(() => {
    process.env.ETSY_API_KEY = "testkeystring:testsecret";
  });

  afterEach(() => {
    process.env.ETSY_API_KEY = previousKey;
  });

  /** Seed a connection and pull the fixture orders, returning the first's id */
  const seedOrder = async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    mockReceipts(fixtureReceipts);
    await syncOrders(ctx.db, ORG);
    return (
      await ctx.pool.query<{ id: string }>(
        "select id from channel_order where external_id = '3456789012'",
      )
    ).rows[0]!.id;
  };

  const input = (channelOrderId: string, trackingNumber = "9400100000000000000001") => ({
    input: { channelOrderId, carrier: "usps", trackingNumber },
  });

  test("a service records tracking on the channel and marks the order shipped", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();

    const result = await ctx.graphqlAs(service).execute<Shipped>(MARK_SHIPPED, input(id));

    expect(result.errors).toBeUndefined();
    expect(result.data?.markOrderShipped?.channelOrder).toMatchObject({
      rowId: id,
      status: "shipped",
      carrier: "usps",
      trackingNumber: "9400100000000000000001",
      shippingAddress: { zip: "55401" },
    });
    expect(result.data?.markOrderShipped?.channelOrder?.shippedAt).toBeTruthy();
    expect(bodies).toEqual([{ tracking_code: "9400100000000000000001", carrier_name: "usps" }]);
  });

  test("the same tracking number again is a no-op returning the order", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();
    const client = ctx.graphqlAs(service);

    const first = await client.execute<Shipped>(MARK_SHIPPED, input(id));
    const second = await client.execute<Shipped>(MARK_SHIPPED, input(id));

    expect(second.errors).toBeUndefined();
    expect(second.data?.markOrderShipped?.channelOrder).toEqual(first.data!.markOrderShipped!.channelOrder);
    expect(bodies).toHaveLength(1);
  });

  test("a workspace admin may mark its own order shipped", async () => {
    const id = await seedOrder();
    mockTracking();

    const result = await ctx.graphqlAs(admin, [ORG], ["admin"]).execute<Shipped>(MARK_SHIPPED, input(id));

    expect(result.errors).toBeUndefined();
    expect(result.data?.markOrderShipped?.channelOrder?.status).toBe("shipped");
  });

  test("a plain member, another workspace and an anonymous caller cannot", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();

    const plain = await ctx.graphqlAs(member, [ORG], ["member"]).execute(MARK_SHIPPED, input(id));
    expect(plain.errors?.[0]?.message).toContain("owners and admins");

    const outsider = await ctx.graphqlAs(admin, [OTHER_ORG], ["owner"]).execute(MARK_SHIPPED, input(id));
    expect(outsider.errors?.[0]?.message).toContain("Not authorized");

    const anonymous = await ctx.graphql.execute(MARK_SHIPPED, input(id));
    expect(anonymous.errors?.[0]?.message).toContain("Unauthorized");

    // A member never learns whether an order exists
    const missing = await ctx
      .graphqlAs(member, [ORG], ["owner"])
      .execute(MARK_SHIPPED, input("00000000-0000-4000-8000-000000000000"));
    expect(missing.errors?.[0]?.message).toContain("Not authorized");

    expect(bodies).toEqual([]);
    const { rows } = await ctx.pool.query("select status from channel_order where id = $1", [id]);
    expect(rows[0]?.status).toBe("paid");
  });

  test("a connection without transactions_w is asked to reconnect, and the order stays paid", async () => {
    const id = await seedOrder();
    mockTracking(403);

    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

    expect(result.errors?.[0]?.message).toContain("transactions_w");
    expect(result.errors?.[0]?.message).toContain("reconnect");
    const { rows } = await ctx.pool.query("select status from channel_order where id = $1", [id]);
    expect(rows[0]?.status).toBe("paid");
  });

  test("a cancelled order cannot be marked shipped", async () => {
    const id = await seedOrder();
    await ctx.pool.query("update channel_order set status = 'cancelled' where id = $1", [id]);
    const bodies = mockTracking();

    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

    expect(result.errors?.[0]?.message).toContain("cancelled");
    expect(bodies).toEqual([]);
  });

  test("concurrent calls with the same tracking number send one shipment", async () => {
    const id = await seedOrder();
    const bodies = mockTracking(200, { delayMs: 100 });
    const client = ctx.graphqlAs(service);

    const results = await Promise.all([
      client.execute<Shipped>(MARK_SHIPPED, input(id)),
      client.execute<Shipped>(MARK_SHIPPED, input(id)),
      client.execute<Shipped>(MARK_SHIPPED, input(id)),
    ]);

    for (const result of results) {
      expect(result.errors).toBeUndefined();
      expect(result.data?.markOrderShipped?.channelOrder?.status).toBe("shipped");
    }
    expect(bodies).toHaveLength(1);
  });

  test("an order cancelled after it was read is re-checked under the lock", async () => {
    const id = await seedOrder();
    const stale = (await loadOrder(ctx.db, id))!;
    await ctx.pool.query("update channel_order set status = 'cancelled' where id = $1", [id]);
    const bodies = mockTracking();

    const attempt = shipOrder(ctx.db, stale, { carrier: "usps", trackingNumber: "9400100000000000000001" });

    await expect(attempt).rejects.toBeInstanceOf(ShipOrderError);
    await expect(attempt).rejects.toThrow("cancelled");
    expect(bodies).toEqual([]);
  });

  test("an order shipped after it was read is a no-op under the lock", async () => {
    const id = await seedOrder();
    const stale = (await loadOrder(ctx.db, id))!;
    await ctx.pool.query(
      "update channel_order set status = 'shipped', tracking_number = '9400100000000000000001' where id = $1",
      [id],
    );
    const bodies = mockTracking();

    await shipOrder(ctx.db, stale, { carrier: "usps", trackingNumber: "9400100000000000000001" });

    expect(bodies).toEqual([]);
  });

  test("a permanent channel refusal passes on the channel's reason, and the order stays paid", async () => {
    const id = await seedOrder();
    mockTracking(400, { error: "carrier_name must be a supported carrier" });

    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

    expect(result.errors?.[0]?.message).toBe(
      "The etsy channel rejected the shipment: carrier_name must be a supported carrier",
    );
    const { rows } = await ctx.pool.query("select status from channel_order where id = $1", [id]);
    expect(rows[0]?.status).toBe("paid");
  });

  test("an unknown receipt is a refusal the caller sees", async () => {
    const id = await seedOrder();
    mockTracking(404, { error: "Receipt not found" });

    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

    expect(result.errors?.[0]?.message).toContain("rejected the shipment: Receipt not found");
  });

  test("a channel outage or an expired token stays a generic, retryable error", async () => {
    const id = await seedOrder();

    for (const status of [500, 503, 401]) {
      mockTracking(status, { error: "internal detail" });

      const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

      expect(result.errors?.[0]?.message).toBe(
        "The sales channel did not accept the shipment; try again later",
      );
    }
    const { rows } = await ctx.pool.query("select status from channel_order where id = $1", [id]);
    expect(rows[0]?.status).toBe("paid");
  });
});
