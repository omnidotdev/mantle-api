import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { eq } from "drizzle-orm";
import { HttpResponse, delay, http } from "msw";

import etsyProvider from "lib/channels/etsy";
import { syncOrders } from "lib/channels/orders";
import { refreshConnection } from "lib/channels/store";
import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { events } from "lib/providers";
import {
  fixtureReceipts,
  mockReceipts,
  seedEtsyConnection,
  seedVariants,
} from "test/factories/channelOrderFixture";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { Mock } from "bun:test";
import type { EtsyReceipt } from "lib/channels/etsy/types";

const ORG = "org-orders";
const OTHER_ORG = "org-other";
const owner = { id: "user-owner", name: "Owner" };
const member = { id: "user-member", name: "Member" };

/** The consumer's poll: paid orders changed since a time, with what to fulfill */
const PAID_ORDERS = /* GraphQL */ `
  query ($since: Datetime!) {
    channelOrders(
      filter: { updatedAt: { greaterThan: $since }, status: { equalTo: "paid" } }
      orderBy: UPDATED_AT_ASC
    ) {
      nodes {
        rowId
        organizationId
        provider
        externalId
        status
        placedAt
        updatedAt
        shippingAddress
        channelOrderLines {
          nodes {
            externalId
            sku
            quantity
            unitPrice
            title
            productVariant { rowId sku supplierFileId }
          }
        }
      }
    }
  }
`;

type PaidOrders = {
  channelOrders: {
    nodes: Array<{
      rowId: string;
      externalId: string;
      status: string;
      shippingAddress: Record<string, unknown> | null;
      channelOrderLines: {
        nodes: Array<{
          externalId: string;
          sku: string | null;
          quantity: number;
          unitPrice: string;
          title: string | null;
          productVariant: { rowId: string; sku: string; supplierFileId: string } | null;
        }>;
      };
    }>;
  };
};

describe("channel order sync", () => {
  const ctx = setupTestContext();
  const previousKey = process.env.ETSY_API_KEY;
  let emit: Mock<typeof events.emit>;
  let receipts: EtsyReceipt[];

  beforeEach(() => {
    process.env.ETSY_API_KEY = "testkeystring:testsecret";
    emit = spyOn(events, "emit").mockResolvedValue(undefined as never);
    receipts = fixtureReceipts();
  });

  afterEach(() => {
    emit.mockRestore();
    process.env.ETSY_API_KEY = previousKey;
  });

  const emitted = async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return emit.mock.calls.map(([event]) => event);
  };

  test("stores new paid orders with their lines and emits once per order", async () => {
    const connectionId = await seedEtsyConnection(ctx.pool, ORG);
    const variants = await seedVariants(ctx.pool, ORG, ["KC-FOX-BLK"]);
    const calls = mockReceipts(() => receipts);

    const { actions, failures } = await syncOrders(ctx.db, ORG);

    expect(failures).toEqual([]);
    expect(actions.map((a) => a.action)).toEqual(["insert", "insert"]);
    // First run looks 30 days back
    const minCreated = Number(calls[0]?.searchParams.get("min_last_modified"));
    expect(Date.now() / 1000 - minCreated).toBeGreaterThan(29 * 86_400);

    const { rows: orders } = await ctx.pool.query(
      "select id, external_id, status, connection_id, shipping_address from channel_order order by external_id",
    );
    expect(orders.map((o) => [o.external_id, o.status, o.connection_id])).toEqual([
      ["3456789012", "paid", connectionId],
      ["3456789013", "paid", connectionId],
    ]);
    expect(orders[0]?.shipping_address).toMatchObject({ city: "Minneapolis", lines: ["100 Example St", "Apt 4"] });

    const { rows: lines } = await ctx.pool.query(
      "select external_id, sku, quantity, unit_price::text, product_variant_id from channel_order_line order by external_id",
    );
    expect(lines).toEqual([
      { external_id: "4100000001", sku: "KC-FOX-BLK", quantity: 1, unit_price: "8.99", product_variant_id: variants["KC-FOX-BLK"] },
      // An unknown SKU is stored with no variant
      { external_id: "4100000002", sku: "KC-OWL-WHT", quantity: 3, unit_price: "9.99", product_variant_id: null },
      { external_id: "4100000003", sku: null, quantity: 1, unit_price: "14.99", product_variant_id: null },
    ]);
    expect(actions[1]?.unresolvedSkus).toEqual(["KC-OWL-WHT"]);

    const published = await emitted();
    expect(published).toHaveLength(2);
    for (const event of published) {
      expect(event.type).toBe("mantle.order.created");
      expect(Object.keys(event.data as object).sort()).toEqual(
        ["connectionId", "externalId", "id", "organizationId", "placedAt", "provider"],
      );
      expect(JSON.stringify(event)).not.toContain("Example St");
    }
  });

  test("a second sync of the same receipts inserts and emits nothing", async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    const calls = mockReceipts(() => receipts);

    await syncOrders(ctx.db, ORG);
    const { rows: before } = await ctx.pool.query("select id, updated_at from channel_order order by id");
    emit.mockClear();

    const { actions } = await syncOrders(ctx.db, ORG);

    expect(actions.map((a) => a.action)).toEqual(["unchanged", "unchanged"]);
    expect(await emitted()).toEqual([]);
    const { rows: after } = await ctx.pool.query("select id, updated_at from channel_order order by id");
    expect(after).toEqual(before);
    expect((await ctx.pool.query("select 1 from channel_order_line")).rowCount).toBe(3);
    // The next pull starts a day before the newest stored order
    expect(Number(calls[1]?.searchParams.get("min_last_modified"))).toBe(1765403600 - 86_400);
  });

  test("updates status and tracking, never going back to paid, and resolves SKUs added later", async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    mockReceipts(() => receipts);
    await syncOrders(ctx.db, ORG);
    const variants = await seedVariants(ctx.pool, ORG, ["KC-OWL-WHT"]);

    receipts[0] = {
      ...receipts[0]!,
      status: "Completed",
      is_shipped: true,
      shipments: [{ carrier_name: "usps", tracking_code: "9400111", shipment_notification_timestamp: 1765500000 }],
    };
    receipts[1] = { ...receipts[1]!, status: "Canceled" };

    const { actions } = await syncOrders(ctx.db, ORG);

    expect(actions.map((a) => [a.externalId, a.action, a.status])).toEqual([
      ["3456789012", "update", "shipped"],
      ["3456789013", "update", "cancelled"],
    ]);
    const { rows } = await ctx.pool.query(
      "select external_id, status, carrier, tracking_number, shipped_at is not null as shipped from channel_order order by external_id",
    );
    expect(rows).toEqual([
      { external_id: "3456789012", status: "shipped", carrier: "usps", tracking_number: "9400111", shipped: true },
      { external_id: "3456789013", status: "cancelled", carrier: null, tracking_number: null, shipped: false },
    ]);
    const { rows: owl } = await ctx.pool.query(
      "select product_variant_id from channel_order_line where sku = 'KC-OWL-WHT'",
    );
    expect(owl[0]?.product_variant_id).toBe(variants["KC-OWL-WHT"]);

    // A channel lagging behind never reopens an order
    receipts[0] = { ...receipts[0]!, status: "Paid", is_shipped: false, shipments: [] };
    await syncOrders(ctx.db, ORG);
    const { rows: still } = await ctx.pool.query(
      "select status from channel_order where external_id = '3456789012'",
    );
    expect(still[0]?.status).toBe("shipped");
    expect(await emitted()).toHaveLength(2);
  });

  test("a stored order follows Etsy's raw status and coupon amount", async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    mockReceipts(() => receipts);
    await syncOrders(ctx.db, ORG);

    receipts[0] = {
      ...receipts[0]!,
      status: "Partially Refunded",
      discount_amt: { amount: 90, divisor: 100, currency_code: "USD" },
    };
    const { actions } = await syncOrders(ctx.db, ORG);

    expect(actions.map((a) => [a.externalId, a.action])).toEqual([
      ["3456789012", "update"],
      ["3456789013", "unchanged"],
    ]);
    const { rows } = await ctx.pool.query(
      "select metadata from channel_order where external_id = '3456789012'",
    );
    expect(rows[0]?.metadata).toEqual({
      currency: "USD",
      discount: 0.9,
      etsyStatus: "Partially Refunded",
    });
  });

  test("an order first seen cancelled is not stored", async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    receipts = [{ ...receipts[0]!, status: "Canceled" }];
    mockReceipts(() => receipts);

    const { actions } = await syncOrders(ctx.db, ORG);

    expect(actions[0]).toMatchObject({ action: "skip" });
    expect((await ctx.pool.query("select 1 from channel_order")).rowCount).toBe(0);
    expect(await emitted()).toEqual([]);
  });

  test("a dry run writes nothing", async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    mockReceipts(() => receipts);

    const { actions } = await syncOrders(ctx.db, ORG, { apply: false });

    expect(actions.map((a) => a.action)).toEqual(["insert", "insert"]);
    expect((await ctx.pool.query("select 1 from channel_order")).rowCount).toBe(0);
    expect(await emitted()).toEqual([]);
  });

  test("the consumer poll reads paid orders with lines and variants; only admins see the address", async () => {
    await seedEtsyConnection(ctx.pool, ORG);
    await seedVariants(ctx.pool, ORG, ["KC-FOX-BLK"]);
    mockReceipts(() => receipts);
    await syncOrders(ctx.db, ORG);
    const since = "2000-01-01T00:00:00Z";

    const service = await ctx.graphqlAs({ id: "fulfillment", name: "Service" }).execute<PaidOrders>(PAID_ORDERS, { since });
    expect(service.errors).toBeUndefined();
    const nodes = service.data!.channelOrders.nodes;
    expect(nodes).toHaveLength(2);
    const fox = nodes.find((node) => node.externalId === "3456789012")!;
    expect(fox.shippingAddress).toMatchObject({ name: "Test Buyer", zip: "55401", country: "US" });
    expect(fox.channelOrderLines.nodes).toEqual([
      {
        externalId: "4100000001",
        sku: "KC-FOX-BLK",
        quantity: 1,
        unitPrice: "8.99",
        title: "Fox keychain, black",
        productVariant: { rowId: expect.any(String), sku: "KC-FOX-BLK", supplierFileId: "slant-KC-FOX-BLK" },
      },
    ]);

    const admin = await ctx.graphqlAs(owner, [ORG], ["admin"]).execute<PaidOrders>(PAID_ORDERS, { since });
    expect(admin.data!.channelOrders.nodes.every((node) => node.shippingAddress !== null)).toBe(true);

    const plain = await ctx.graphqlAs(member, [ORG], ["member"]).execute<PaidOrders>(PAID_ORDERS, { since });
    expect(plain.errors).toBeUndefined();
    expect(plain.data!.channelOrders.nodes).toHaveLength(2);
    expect(plain.data!.channelOrders.nodes.map((node) => node.shippingAddress)).toEqual([null, null]);

    const outsider = await ctx.graphqlAs(member, [OTHER_ORG]).execute<PaidOrders>(PAID_ORDERS, { since });
    expect(outsider.data!.channelOrders.nodes).toEqual([]);
  });

  test("orders are read-only over GraphQL", async () => {
    const result = await ctx
      .graphqlAs(owner, [ORG])
      .execute(`mutation { createChannelOrder(input: {}) { clientMutationId } }`);
    expect(result.errors?.[0]?.message).toContain("createChannelOrder");
  });
});

describe("connection token refresh", () => {
  const ctx = setupTestContext();
  const previousKey = process.env.ETSY_API_KEY;

  beforeEach(() => {
    process.env.ETSY_API_KEY = "testkeystring:testsecret";
  });

  afterEach(() => {
    process.env.ETSY_API_KEY = previousKey;
  });

  test("concurrent refreshes of an expiring connection make one token call", async () => {
    const id = await seedEtsyConnection(ctx.pool, ORG);
    await ctx.pool.query(
      "update channel_connection set credentials = credentials || jsonb_build_object('expiresAt', $2::bigint) where id = $1",
      [id, Date.now() - 1000],
    );
    let calls = 0;
    mswServer.use(
      http.post("https://api.etsy.com/v3/public/oauth/token", async () => {
        calls++;
        await delay(200);
        return HttpResponse.json({ access_token: `access-${calls}`, refresh_token: `refresh-${calls}`, expires_in: 3600 });
      }),
    );
    const [stale] = await ctx.db.select().from(channelConnectionTable).where(eq(channelConnectionTable.id, id));

    const refreshed = await Promise.all([
      refreshConnection(ctx.db, etsyProvider, stale!),
      refreshConnection(ctx.db, etsyProvider, stale!),
      refreshConnection(ctx.db, etsyProvider, stale!),
    ]);

    expect(calls).toBe(1);
    for (const connection of refreshed) {
      expect(connection.credentials).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" });
    }
    const { rows } = await ctx.pool.query("select credentials from channel_connection where id = $1", [id]);
    expect(rows[0]?.credentials).toMatchObject({ refreshToken: "refresh-1" });
  });
});
