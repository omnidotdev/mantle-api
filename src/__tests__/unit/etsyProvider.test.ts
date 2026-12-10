import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HttpResponse, http } from "msw";

import etsyProvider from "lib/channels/etsy";
import { etsyHeaders } from "lib/channels/etsy/api";
import { mswServer } from "test/setup/mswServer";

import listings from "../fixtures/etsy/listings.json";
import fox from "../fixtures/etsy/inventory-1423804501.json";

import type { EtsyInventoryUpdate } from "lib/channels/etsy/types";
import type { ChannelAuth, ChannelVariant } from "lib/channels/types";

const API = "https://openapi.etsy.com/v3/application";
const FOX_ID = "1423804501";
const SHOP_ID = "40908492";
const FOX_LISTING = listings.results[0]!;

const auth: ChannelAuth = {
  externalShopId: SHOP_ID,
  credentials: {
    accessToken: "access-token",
    refreshToken: "refresh-token",
    expiresAt: Date.now() + 3_600_000,
  },
};

type Seen = { method: string; path: string; apiKey: string | null; authorization: string | null; body?: unknown };

/** Mock the Etsy endpoints the provider calls, recording every request */
const mockEtsy = () => {
  const seen: Seen[] = [];
  const record = async (request: Request, body?: unknown) => {
    seen.push({
      method: request.method,
      path: new URL(request.url).pathname.replace("/v3/application", ""),
      apiKey: request.headers.get("x-api-key"),
      authorization: request.headers.get("authorization"),
      body,
    });
  };

  mswServer.use(
    http.get(`${API}/listings/:id`, async ({ request }) => {
      await record(request);
      return HttpResponse.json(FOX_LISTING);
    }),
    http.get(`${API}/listings/:id/images`, async ({ request }) => {
      await record(request);
      return HttpResponse.json({ results: [{ url_fullxfull: "https://img.test/fox.jpg" }] });
    }),
    http.get(`${API}/listings/:id/inventory`, async ({ request }) => {
      await record(request);
      return HttpResponse.json(fox);
    }),
    http.put(`${API}/listings/:id/inventory`, async ({ request }) => {
      await record(request, await request.json());
      return HttpResponse.json(fox);
    }),
    http.patch(`${API}/shops/:shop/listings/:id`, async ({ request }) => {
      await record(request, await request.json());
      return HttpResponse.json(FOX_LISTING);
    }),
    http.post(`${API}/shops/:shop/listings`, async ({ request }) => {
      await record(request, await request.json());
      return HttpResponse.json({ ...FOX_LISTING, listing_id: 555, state: "draft", url: "https://www.etsy.com/listing/555" });
    }),
    http.post(`${API}/shops/:shop/listings/:id/images`, async ({ request }) => {
      const form = await request.formData();
      await record(request, { rank: form.get("rank"), hasImage: form.get("image") instanceof Blob });
      return HttpResponse.json({ listing_image_id: 1 });
    }),
    http.get("https://img.test/:name", () =>
      HttpResponse.arrayBuffer(new Uint8Array([1, 2, 3]).buffer, { headers: { "Content-Type": "image/jpeg" } }),
    ),
  );

  return seen;
};

describe("Etsy provider", () => {
  const previousKey = process.env.ETSY_API_KEY;

  beforeEach(() => {
    process.env.ETSY_API_KEY = "testkeystring:testsecret";
  });

  afterEach(() => {
    mswServer.resetHandlers();
    process.env.ETSY_API_KEY = previousKey;
  });

  test("sends the full keystring:shared_secret as x-api-key, with the OAuth token", () => {
    expect(etsyHeaders({ accessToken: "abc" })).toEqual({
      "x-api-key": "testkeystring:testsecret",
      Authorization: "Bearer abc",
    });
    expect(etsyHeaders({})).toEqual({ "x-api-key": "testkeystring:testsecret" });
  });

  test("refuses an API key without its shared secret", () => {
    process.env.ETSY_API_KEY = "testkeystring";
    expect(() => etsyHeaders({})).toThrow("keystring:shared_secret");
  });

  test("reads a listing and its inventory with the full key on every call", async () => {
    const seen = mockEtsy();

    const listing = await etsyProvider.getListing(auth, FOX_ID);
    const inventory = await etsyProvider.getInventory(auth, FOX_ID);

    expect(listing).toMatchObject({
      externalId: FOX_ID,
      price: 8.99,
      isMadeToOrder: true,
      imageUrls: ["https://img.test/fox.jpg"],
      metadata: { title: FOX_LISTING.title, taxonomyId: 130, shippingProfileId: 195041399355 },
    });
    expect(inventory.variants).toHaveLength(16);
    expect(inventory.metadata).toMatchObject({ readinessStateId: 1402585206200 });
    for (const call of seen) {
      expect(call.apiKey).toBe("testkeystring:testsecret");
      expect(call.authorization).toBe("Bearer access-token");
    }
  });

  test("retries a call over the per-second rate limit", async () => {
    let calls = 0;
    mswServer.use(
      http.get(`${API}/listings/:id/inventory`, () => {
        calls++;
        return calls === 1
          ? HttpResponse.json({ error: "Exceeded per second rate limit" }, { status: 429, headers: { "retry-after": "0.01" } })
          : HttpResponse.json(fox);
      }),
    );

    const { variants } = await etsyProvider.getInventory(auth, FOX_ID);

    expect(calls).toBe(2);
    expect(variants).toHaveLength(16);
  });

  test("reports Etsy's reason without the request's credentials", async () => {
    mswServer.use(
      http.get(`${API}/listings/:id/inventory`, () =>
        HttpResponse.json({ error: "Access token is required" }, { status: 401 }),
      ),
    );

    const failure = etsyProvider.getInventory(auth, FOX_ID);

    await expect(failure).rejects.toThrow("Etsy getListingInventory failed (401): Access token is required");
    await expect(failure).rejects.not.toThrow("access-token");
  });

  test("writes price, SKU and quantity through the inventory endpoint", async () => {
    const seen = mockEtsy();
    const { variants } = await etsyProvider.getInventory(auth, FOX_ID);
    const repriced = variants.map((v) => (v.sku === "3DP-FIG-FOX-M" ? { ...v, price: 13.99 } : v));

    await etsyProvider.updateInventory(auth, FOX_ID, repriced);

    const put = seen.find((call) => call.method === "PUT");
    expect(put?.path).toBe(`/listings/${FOX_ID}/inventory`);
    const body = put?.body as EtsyInventoryUpdate;
    expect(Object.keys(body).sort()).toEqual([
      "price_on_property",
      "products",
      "quantity_on_property",
      "readiness_state_on_property",
      "sku_on_property",
    ]);
    expect(body.products).toHaveLength(16);
    expect(body.products[0]?.offerings[0]).toEqual({
      price: 13.99,
      quantity: 999,
      is_enabled: true,
      readiness_state_id: 1402585206200,
    });
    expect(body.price_on_property).toEqual([47626759834]);
  });

  test("updates listing fields without price or quantity", async () => {
    const seen = mockEtsy();

    await etsyProvider.updateListing(auth, {
      externalId: FOX_ID,
      title: "x".repeat(200),
      tags: ["fox", "this tag is far too long to keep"],
    });

    const patch = seen.find((call) => call.method === "PATCH");
    expect(patch?.path).toBe(`/shops/${SHOP_ID}/listings/${FOX_ID}`);
    expect(patch?.body).toEqual({ title: "x".repeat(140), tags: ["fox"] });
  });

  test("creates a listing as a draft with images and inventory, never activating it", async () => {
    const seen = mockEtsy();
    const variants: ChannelVariant[] = ["Black", "White"].map((color) => ({
      sku: "3DP-NEW",
      options: { color },
      price: 9.99,
      quantity: 999,
      isActive: true,
    }));

    const created = await etsyProvider.createListing(auth, {
      title: "New thing",
      description: "A new thing",
      tags: ["new"],
      imageUrls: ["https://img.test/a.jpg", "https://img.test/b.jpg"],
      variants,
      metadata: {
        whoMade: "i_did",
        whenMade: "made_to_order",
        taxonomyId: 130,
        shippingProfileId: 195041399355,
        readinessStateId: 1402585206200,
        itemWeight: 2,
        itemWeightUnit: "oz",
        itemLength: 6,
        itemWidth: 4,
        itemHeight: 1,
        itemDimensionsUnit: "in",
      },
    });

    expect(created).toEqual({ externalId: "555", url: "https://www.etsy.com/listing/555" });
    const create = seen.find((call) => call.method === "POST" && call.path === `/shops/${SHOP_ID}/listings`);
    expect(create?.body).toMatchObject({
      type: "physical",
      title: "New thing",
      price: 9.99,
      quantity: 999,
      taxonomy_id: 130,
      readiness_state_id: 1402585206200,
      item_weight: 2,
      item_weight_unit: "oz",
      item_length: 6,
      item_width: 4,
      item_height: 1,
      item_dimensions_unit: "in",
    });
    expect(create?.body).not.toHaveProperty("state");
    expect(seen.filter((call) => call.path.endsWith("/images") && call.method === "POST").map((c) => c.body)).toEqual([
      { rank: "1", hasImage: true },
      { rank: "2", hasImage: true },
    ]);
    expect(seen.some((call) => call.method === "PUT" && call.path === "/listings/555/inventory")).toBe(true);
    expect(seen.some((call) => call.method === "PATCH")).toBe(false);
  });

  test("refuses a draft missing the fields Etsy requires", async () => {
    mockEtsy();

    await expect(
      etsyProvider.createListing(auth, { title: "x", description: "x", tags: [], imageUrls: [], variants: [], metadata: {} }),
    ).rejects.toThrow("taxonomyId");
  });

  test("leaves the package fields out of a draft that sets none", async () => {
    const seen = mockEtsy();

    await etsyProvider.createListing(auth, {
      title: "x",
      description: "x",
      tags: [],
      imageUrls: [],
      variants: [{ sku: "3DP-NEW", options: { color: "Black" }, price: 9.99, quantity: 1, isActive: true }],
      metadata: { whoMade: "i_did", whenMade: "made_to_order", taxonomyId: 130, shippingProfileId: 1, readinessStateId: 1 },
    });

    const create = seen.find((call) => call.method === "POST" && call.path === `/shops/${SHOP_ID}/listings`);
    expect(Object.keys(create?.body ?? {}).filter((key) => key.startsWith("item_"))).toEqual([]);
  });

  describe("token refresh", () => {
    test("keeps tokens that are still valid", async () => {
      expect(await etsyProvider.refreshTokenIfNeeded(auth)).toBe(auth);
    });

    test("refreshes an expired legacy ISO expiry and stores epoch milliseconds", async () => {
      mswServer.use(
        http.post("https://api.etsy.com/v3/public/oauth/token", () =>
          HttpResponse.json({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600 }),
        ),
      );
      const before = Date.now();

      const refreshed = await etsyProvider.refreshTokenIfNeeded({
        ...auth,
        credentials: { ...auth.credentials, expiresAt: new Date(before - 1000).toISOString() },
      });

      expect(refreshed.credentials).toMatchObject({ accessToken: "new-access", refreshToken: "new-refresh" });
      const expiresAt: unknown = refreshed.credentials.expiresAt;
      expect(typeof expiresAt).toBe("number");
      expect(expiresAt as number).toBeGreaterThanOrEqual(before + 3_600_000);
    });

    test("leaves an API-key-only auth alone", async () => {
      const keyOnly: ChannelAuth = { credentials: {}, externalShopId: SHOP_ID };
      expect(await etsyProvider.refreshTokenIfNeeded(keyOnly)).toBe(keyOnly);
    });
  });
});
