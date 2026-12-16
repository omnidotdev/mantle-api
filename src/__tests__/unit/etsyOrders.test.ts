import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HttpResponse, http } from "msw";

import etsyProvider from "lib/channels/etsy";
import { EtsyApiError } from "lib/channels/etsy/api";
import { toChannelOrder } from "lib/channels/etsy/orders";
import { ChannelRejectedError, ChannelScopeError } from "lib/channels/errors";
import { mswServer } from "test/setup/mswServer";

import receipts from "../fixtures/etsy/receipts.json";

import type { EtsyReceipt } from "lib/channels/etsy/types";
import type { ChannelAuth } from "lib/channels/types";

const API = "https://openapi.etsy.com/v3/application";
const SHOP_ID = "40908492";

const SINGLE = receipts.results[0] as unknown as EtsyReceipt;
const MULTI = receipts.results[1] as unknown as EtsyReceipt;

const auth: ChannelAuth = {
  externalShopId: SHOP_ID,
  credentials: {
    accessToken: "access-token",
    refreshToken: "refresh-token",
    expiresAt: Date.now() + 3_600_000,
  },
};

describe("Etsy receipts to channel orders", () => {
  test("maps a paid single-line receipt, its address and its line keyed by transaction id", () => {
    const order = toChannelOrder(SINGLE);

    expect(order).toEqual({
      externalId: "3456789012",
      status: "paid",
      placedAt: new Date(1765400000 * 1000),
      shippingAddress: {
        name: "Test Buyer",
        lines: ["100 Example St", "Apt 4"],
        city: "Minneapolis",
        state: "MN",
        zip: "55401",
        country: "US",
        phone: null,
      },
      shippedAt: null,
      carrier: null,
      trackingNumber: null,
      trackingNumbers: [],
      lines: [
        {
          externalId: "4100000001",
          sku: "KC-FOX-BLK",
          quantity: 1,
          unitPrice: 8.99,
          title: "Fox keychain, black",
        },
      ],
      metadata: { currency: "USD", etsyStatus: "Paid" },
    });
  });

  test("keeps a coupon's discount amount (Etsy never says which code)", () => {
    const order = toChannelOrder({
      ...SINGLE,
      discount_amt: { amount: 180, divisor: 100, currency_code: "USD" },
    });
    expect(order?.metadata).toEqual({
      currency: "USD",
      discount: 1.8,
      etsyStatus: "Paid",
    });
  });

  test("maps a multi-quantity, multi-line receipt with the unit price per line", () => {
    const order = toChannelOrder(MULTI)!;

    expect(order.lines).toEqual([
      { externalId: "4100000002", sku: "KC-OWL-WHT", quantity: 3, unitPrice: 9.99, title: "Owl keychain, white" },
      { externalId: "4100000003", sku: null, quantity: 1, unitPrice: 14.99, title: "Wall art, no SKU" },
    ]);
    expect(order.shippingAddress?.lines).toEqual(["5 Sample Ave"]);
    expect(order.shippingAddress?.country).toBe("CA");
  });

  test("skips an unpaid receipt", () => {
    expect(toChannelOrder({ ...SINGLE, is_paid: false })).toBeNull();
  });

  test("maps a canceled or fully refunded receipt to cancelled, even once shipped", () => {
    expect(toChannelOrder({ ...SINGLE, status: "Canceled" })?.status).toBe("cancelled");
    expect(toChannelOrder({ ...SINGLE, status: "Fully Refunded", is_shipped: true })?.status).toBe("cancelled");
    expect(toChannelOrder({ ...SINGLE, status: "Partially Refunded" })?.status).toBe("paid");
  });

  test("maps a shipped receipt with its latest tracking and every shipment's number", () => {
    const order = toChannelOrder({
      ...SINGLE,
      status: "Completed",
      is_shipped: true,
      shipments: [
        { carrier_name: "usps", tracking_code: "9400100000000000000001", shipment_notification_timestamp: 1765500000 },
        { carrier_name: "ups", tracking_code: "1Z999", shipment_notification_timestamp: 1765600000 },
      ],
    });

    expect(order).toMatchObject({
      status: "shipped",
      carrier: "ups",
      trackingNumber: "1Z999",
      trackingNumbers: ["9400100000000000000001", "1Z999"],
      shippedAt: new Date(1765600000 * 1000),
    });
  });
});

describe("Etsy order calls", () => {
  const previousKey = process.env.ETSY_API_KEY;

  beforeEach(() => {
    process.env.ETSY_API_KEY = "testkeystring:testsecret";
  });

  afterEach(() => {
    mswServer.resetHandlers();
    process.env.ETSY_API_KEY = previousKey;
  });

  test("lists paid receipts changed since the given time, every page, without unpaid ones", async () => {
    const seen: URL[] = [];
    // 100 paid receipts fill the first page; the second holds an unpaid one
    const all = [
      ...Array.from({ length: 100 }, (_, i) => ({ ...SINGLE, receipt_id: 1000 + i })),
      { ...MULTI, receipt_id: 2000, is_paid: false },
    ];
    mswServer.use(
      http.get(`${API}/shops/:shop/receipts`, ({ request }) => {
        const url = new URL(request.url);
        seen.push(url);
        const offset = Number(url.searchParams.get("offset"));
        const limit = Number(url.searchParams.get("limit"));
        return HttpResponse.json({ count: all.length, results: all.slice(offset, offset + limit) });
      }),
    );

    const since = new Date("2026-12-01T00:00:00Z");
    const orders = await etsyProvider.listOrders!(auth, since);

    expect(orders).toHaveLength(100);
    expect(orders.map((order) => order.externalId)).not.toContain("2000");
    expect(seen[0]?.pathname).toBe(`/v3/application/shops/${SHOP_ID}/receipts`);
    expect(seen[0]?.searchParams.get("was_paid")).toBe("true");
    expect(seen[0]?.searchParams.get("min_last_modified")).toBe(String(since.getTime() / 1000));
    expect(seen[0]?.searchParams.get("limit")).toBe("100");
    expect(seen.map((url) => url.searchParams.get("offset"))).toEqual(["0", "100"]);
  });

  test("markShipped posts the tracking code and lowercased carrier name, form-encoded, to the receipt", async () => {
    const seen: Array<{ path: string; contentType: string | null; body: string; authorization: string | null }> = [];
    mswServer.use(
      http.post(`${API}/shops/:shop/receipts/:receipt/tracking`, async ({ request }) => {
        seen.push({
          path: new URL(request.url).pathname,
          contentType: request.headers.get("content-type"),
          body: await request.text(),
          authorization: request.headers.get("authorization"),
        });
        return HttpResponse.json({ receipt_id: 3456789012 });
      }),
    );

    await etsyProvider.markShipped!(auth, "3456789012", { carrier: "USPS", trackingNumber: "9400100000000000000001" });

    expect(seen).toEqual([
      {
        path: `/v3/application/shops/${SHOP_ID}/receipts/3456789012/tracking`,
        contentType: "application/x-www-form-urlencoded",
        body: "tracking_code=9400100000000000000001&carrier_name=usps",
        authorization: "Bearer access-token",
      },
    ]);
  });

  test("markShipped form-encodes a carrier name with spaces and symbols", async () => {
    const bodies: string[] = [];
    mswServer.use(
      http.post(`${API}/shops/:shop/receipts/:receipt/tracking`, async ({ request }) => {
        bodies.push(await request.text());
        return HttpResponse.json({ receipt_id: 3456789012 });
      }),
    );

    await etsyProvider.markShipped!(auth, "3456789012", { carrier: "Royal Mail & Co", trackingNumber: "AB 12" });

    expect(bodies).toEqual(["tracking_code=AB+12&carrier_name=royal+mail+%26+co"]);
  });

  test("a missing transactions_w scope asks for the connection to be reconnected", async () => {
    mswServer.use(
      http.post(`${API}/shops/:shop/receipts/:receipt/tracking`, () =>
        HttpResponse.json({ error: "insufficient scope" }, { status: 403 }),
      ),
    );

    const attempt = etsyProvider.markShipped!(auth, "3456789012", { carrier: "usps", trackingNumber: "1" });

    await expect(attempt).rejects.toBeInstanceOf(ChannelScopeError);
    await expect(attempt).rejects.toThrow("transactions_w");
  });

  test("a permanent 4xx refusal carries Etsy's reason", async () => {
    mswServer.use(
      http.post(`${API}/shops/:shop/receipts/:receipt/tracking`, () =>
        HttpResponse.json({ error: "carrier_name is invalid" }, { status: 400 }),
      ),
    );

    const attempt = etsyProvider.markShipped!(auth, "3456789012", { carrier: "nope", trackingNumber: "1" });

    await expect(attempt).rejects.toBeInstanceOf(ChannelRejectedError);
    await expect(attempt).rejects.toMatchObject({ provider: "etsy", status: 400, reason: "carrier_name is invalid" });
  });

  test("a server error or an expired token is not a refusal", async () => {
    for (const status of [500, 401]) {
      mswServer.use(
        http.post(`${API}/shops/:shop/receipts/:receipt/tracking`, () =>
          HttpResponse.json({ error: "try later" }, { status }),
        ),
      );

      const attempt = etsyProvider.markShipped!(auth, "3456789012", { carrier: "usps", trackingNumber: "1" });

      await expect(attempt).rejects.toBeInstanceOf(EtsyApiError);
    }
  });

  test("markShipped gives up at its deadline, even mid rate-limit backoff", async () => {
    mswServer.use(
      http.post(`${API}/shops/:shop/receipts/:receipt/tracking`, () =>
        HttpResponse.json({ error: "slow down" }, { status: 429, headers: { "retry-after": "30" } }),
      ),
    );
    const started = Date.now();

    const attempt = etsyProvider.markShipped!(
      auth,
      "3456789012",
      { carrier: "usps", trackingNumber: "1" },
      { signal: AbortSignal.timeout(200) },
    );

    await expect(attempt).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("shipmentTrackingNumbers reads the tracking codes already on the receipt", async () => {
    const seen: string[] = [];
    mswServer.use(
      http.get(`${API}/shops/:shop/receipts/:receipt`, ({ request }) => {
        seen.push(new URL(request.url).pathname);
        return HttpResponse.json({
          ...SINGLE,
          shipments: [
            { carrier_name: "ups", tracking_code: "1Z999", shipment_notification_timestamp: 1765600000 },
            { carrier_name: "usps", tracking_code: null, shipment_notification_timestamp: 1765550000 },
            { carrier_name: "usps", tracking_code: "9400100000000000000001", shipment_notification_timestamp: 1765500000 },
          ],
        });
      }),
    );

    expect(await etsyProvider.shipmentTrackingNumbers!(auth, "3456789012")).toEqual(["9400100000000000000001", "1Z999"]);
    expect(seen).toEqual([`/v3/application/shops/${SHOP_ID}/receipts/3456789012`]);
  });
});
