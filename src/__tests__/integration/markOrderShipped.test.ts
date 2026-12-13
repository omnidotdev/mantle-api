import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HttpResponse, http } from "msw";

import { syncOrders } from "lib/channels/orders";
import { SHIP_CLAIM_TTL_MS, ShipOrderError, loadOrder, shipOrder } from "lib/channels/shipOrder";
import {
  ETSY_API,
  fixtureReceipts,
  mockReceipts,
  mockTracking,
  seedEtsyConnection,
} from "test/factories/channelOrderFixture";
import { mswServer } from "test/setup/mswServer";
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

  test("a concurrent second call is held off by the claim and sends nothing", async () => {
    const id = await seedOrder();
    const bodies = mockTracking(200, { delayMs: 200 });
    const client = ctx.graphqlAs(service);

    const results = await Promise.all([
      client.execute<Shipped>(MARK_SHIPPED, input(id)),
      client.execute<Shipped>(MARK_SHIPPED, input(id)),
      client.execute<Shipped>(MARK_SHIPPED, input(id)),
    ]);

    const succeeded = results.filter((result) => !result.errors);
    const heldOff = results.filter((result) => result.errors);
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]?.data?.markOrderShipped?.channelOrder?.status).toBe("shipped");
    for (const result of heldOff) {
      expect(result.errors?.[0]?.message).toContain("already being marked shipped");
      expect(result.errors?.[0]?.extensions?.code).toBe("SHIP_IN_PROGRESS");
    }
    expect(bodies).toHaveLength(1);

    // Once the shipment is recorded the claim is gone and a retry is a no-op
    const retry = await client.execute<Shipped>(MARK_SHIPPED, input(id));
    expect(retry.errors).toBeUndefined();
    expect(bodies).toHaveLength(1);
    const { rows } = await ctx.pool.query("select ship_claimed_at from channel_order where id = $1", [id]);
    expect(rows[0]?.ship_claimed_at).toBeNull();
  });

  test("a fresh claim blocks the post, and a claim older than the TTL is taken over", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();
    const client = ctx.graphqlAs(service);

    await ctx.pool.query("update channel_order set ship_claimed_at = now() where id = $1", [id]);
    const blocked = await client.execute(MARK_SHIPPED, input(id));
    expect(blocked.errors?.[0]?.message).toContain("already being marked shipped");
    expect(bodies).toEqual([]);

    await ctx.pool.query(
      `update channel_order set ship_claimed_at = now() - interval '${SHIP_CLAIM_TTL_MS + 1000} milliseconds' where id = $1`,
      [id],
    );
    const taken = await client.execute<Shipped>(MARK_SHIPPED, input(id));
    expect(taken.errors).toBeUndefined();
    expect(taken.data?.markOrderShipped?.channelOrder?.status).toBe("shipped");
    expect(bodies).toHaveLength(1);
  });

  test("a retry after a late failure finds the shipment on the channel and does not send it again", async () => {
    const id = await seedOrder();
    // Etsy applies the shipment, then answers 503
    const bodies = mockTracking(503, { error: "unavailable", appliesOnError: true });
    const client = ctx.graphqlAs(service);

    const failed = await client.execute(MARK_SHIPPED, input(id));
    expect(failed.errors?.[0]?.message).toContain("try again later");
    expect(failed.errors?.[0]?.extensions?.code).toBe("CHANNEL_UNAVAILABLE");
    const { rows } = await ctx.pool.query("select ship_claimed_at, status from channel_order where id = $1", [id]);
    expect(rows[0]).toEqual({ ship_claimed_at: null, status: "paid" });

    const retried = await client.execute<Shipped>(MARK_SHIPPED, input(id));
    expect(retried.errors).toBeUndefined();
    expect(retried.data?.markOrderShipped?.channelOrder).toMatchObject({
      status: "shipped",
      trackingNumber: "9400100000000000000001",
    });
    expect(bodies).toHaveLength(1);
  });

  test("a failed call the channel did not apply is sent again by a retry", async () => {
    const id = await seedOrder();
    mockTracking(503, { error: "unavailable" });
    const client = ctx.graphqlAs(service);

    const failed = await client.execute(MARK_SHIPPED, input(id));
    expect(failed.errors?.[0]?.message).toContain("try again later");

    const bodies = mockTracking();
    const retried = await client.execute<Shipped>(MARK_SHIPPED, input(id));
    expect(retried.errors).toBeUndefined();
    expect(bodies).toHaveLength(1);
  });

  test("a failed record write after the channel accepted is repaired by a retry without a second send", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();
    const client = ctx.graphqlAs(service);

    await ctx.pool.query(`
      create or replace function test_fail_record_shipment() returns trigger language plpgsql as $$
      begin raise exception 'record write failed'; end $$;
      create trigger test_fail_record_shipment before update on channel_order
        for each row when (new.status = 'shipped') execute function test_fail_record_shipment();
    `);
    try {
      const failed = await client.execute(MARK_SHIPPED, input(id));
      expect(failed.errors?.[0]?.message).toContain("try again later");
    } finally {
      await ctx.pool.query(`
        drop trigger if exists test_fail_record_shipment on channel_order;
        drop function if exists test_fail_record_shipment();
      `);
    }
    expect(bodies).toHaveLength(1);
    const before = await ctx.pool.query("select status, ship_claimed_at from channel_order where id = $1", [id]);
    expect(before.rows[0]).toEqual({ status: "paid", ship_claimed_at: null });

    const retried = await client.execute<Shipped>(MARK_SHIPPED, input(id));
    expect(retried.errors).toBeUndefined();
    expect(retried.data?.markOrderShipped?.channelOrder?.status).toBe("shipped");
    expect(bodies).toHaveLength(1);
  });

  test("a retried earlier number of a split shipment is a no-op and keeps the latest tracking", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();
    const client = ctx.graphqlAs(service);

    await client.execute(MARK_SHIPPED, input(id, "T1"));
    await client.execute(MARK_SHIPPED, input(id, "T2"));
    const retried = await client.execute<Shipped>(MARK_SHIPPED, input(id, "T1"));

    expect(retried.errors).toBeUndefined();
    expect(retried.data?.markOrderShipped?.channelOrder?.trackingNumber).toBe("T2");
    expect(bodies).toEqual([
      { tracking_code: "T1", carrier_name: "usps" },
      { tracking_code: "T2", carrier_name: "usps" },
    ]);
    const { rows } = await ctx.pool.query(
      "select tracking_number, shipped_tracking_numbers from channel_order where id = $1",
      [id],
    );
    expect(rows[0]).toEqual({ tracking_number: "T2", shipped_tracking_numbers: ["T1", "T2"] });
  });

  test("the order sync leaves a shipping claim alone and records the channel's tracking as sent", async () => {
    const id = await seedOrder();
    await ctx.pool.query("update channel_order set ship_claimed_at = now() where id = $1", [id]);
    mockReceipts(() =>
      fixtureReceipts().map((receipt) => ({
        ...receipt,
        is_shipped: true,
        shipments: [{ carrier_name: "usps", tracking_code: "CH1", shipment_notification_timestamp: 1_700_000_000 }],
      })),
    );

    await syncOrders(ctx.db, ORG);

    const { rows } = await ctx.pool.query(
      "select status, tracking_number, shipped_tracking_numbers, ship_claimed_at from channel_order where id = $1",
      [id],
    );
    expect(rows[0]).toMatchObject({ status: "shipped", tracking_number: "CH1", shipped_tracking_numbers: ["CH1"] });
    expect(rows[0]?.ship_claimed_at).not.toBeNull();

    // The channel's own number is never sent back to it
    await ctx.pool.query("update channel_order set ship_claimed_at = null where id = $1", [id]);
    const bodies = mockTracking();
    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id, "CH1"));
    expect(result.errors).toBeUndefined();
    expect(bodies).toEqual([]);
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

  test("an unknown receipt refused when the channel's order is read is a refusal, and nothing is sent", async () => {
    const id = await seedOrder();
    const bodies = mockTracking(200, { receiptStatus: 404, error: "Receipt not found" });

    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

    expect(result.errors?.[0]?.message).toBe("The etsy channel rejected the shipment: Receipt not found");
    expect(result.errors?.[0]?.extensions?.code).toBe("SHIP_REJECTED");
    expect(bodies).toEqual([]);
    const { rows } = await ctx.pool.query("select status, ship_claimed_at from channel_order where id = $1", [id]);
    expect(rows[0]).toEqual({ status: "paid", ship_claimed_at: null });
  });

  test("an order the sync cancels while the shipment is sent stays cancelled, with the number recorded", async () => {
    const id = await seedOrder();
    mockTracking();
    mswServer.use(
      http.post(`${ETSY_API}/shops/:shop/receipts/:receipt/tracking`, async () => {
        await ctx.pool.query("update channel_order set status = 'cancelled' where id = $1", [id]);
        return HttpResponse.json({ receipt_id: 1 });
      }),
    );

    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id));

    expect(result.errors).toBeUndefined();
    const { rows } = await ctx.pool.query(
      "select status, tracking_number, shipped_tracking_numbers, ship_claimed_at from channel_order where id = $1",
      [id],
    );
    expect(rows[0]).toEqual({
      status: "cancelled",
      tracking_number: "9400100000000000000001",
      shipped_tracking_numbers: ["9400100000000000000001"],
      ship_claimed_at: null,
    });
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

  test("the sync records a split shipment's other number without regressing the latest tracking", async () => {
    const id = await seedOrder();
    const bodies = mockTracking();
    await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id, "T2"));
    mockReceipts(() =>
      fixtureReceipts().map((receipt) => ({
        ...receipt,
        is_shipped: true,
        shipments: [
          { carrier_name: "ups", tracking_code: "T1", shipment_notification_timestamp: 1_700_000_000 },
          { carrier_name: "usps", tracking_code: "T2", shipment_notification_timestamp: 1_700_000_100 },
        ],
      })),
    );

    await syncOrders(ctx.db, ORG);

    const { rows } = await ctx.pool.query(
      "select tracking_number, carrier, shipped_tracking_numbers from channel_order where id = $1",
      [id],
    );
    expect(rows[0]).toEqual({ tracking_number: "T2", carrier: "usps", shipped_tracking_numbers: ["T2", "T1"] });

    // T1 is already on the channel, so marking it shipped sends nothing
    const result = await ctx.graphqlAs(service).execute(MARK_SHIPPED, input(id, "T1"));
    expect(result.errors).toBeUndefined();
    expect(bodies).toEqual([{ tracking_code: "T2", carrier_name: "usps" }]);
  });
});
