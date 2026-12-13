import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HttpResponse, http } from "msw";

import { formatReconcilePlan, renderTable } from "lib/channels/diffTable";
import etsyProvider from "lib/channels/etsy";
import { planPush, toChannelVariants } from "lib/channels/push";
import { planReconcile, shortName } from "lib/channels/reconcile";
import { effectiveAmount } from "lib/channels/variants";
import { mswServer } from "test/setup/mswServer";

import listings from "../fixtures/etsy/listings.json";
import fox from "../fixtures/etsy/inventory-1423804501.json";
import hummingbird from "../fixtures/etsy/inventory-1594866334.json";
import dna from "../fixtures/etsy/inventory-1619036231.json";

import type { LinkedProduct, ReconcilePlan } from "lib/channels/reconcile";
import type { ChannelAuth, ChannelInventory, ChannelListing } from "lib/channels/types";
import type { SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductVariant } from "lib/db/schema/productVariant.table";

const API = "https://openapi.etsy.com/v3/application";
const ORG = "819d7055-1c93-4634-9eb0-0a88b399e5fe";
const FOX = "1423804501";
const DNA = "1619036231";
const HUMMINGBIRD = "1594866334";
const INVENTORIES: Record<string, object> = { [FOX]: fox, [DNA]: dna, [HUMMINGBIRD]: hummingbird };

const auth: ChannelAuth = { credentials: {}, externalShopId: "40908492" };

const fetchEtsy = async (id: string): Promise<{ listing: ChannelListing; inventory: ChannelInventory }> => ({
  listing: await etsyProvider.getListing(auth, id),
  inventory: await etsyProvider.getInventory(auth, id),
});

/** A product row as stored */
const productRow = (overrides: Partial<SelectProduct> = {}): SelectProduct => ({
  id: "product-1",
  organizationId: ORG,
  name: "Product",
  description: null,
  sku: null,
  unitPrice: null,
  currentQuantity: 0,
  lowStockThreshold: null,
  supplierId: null,
  fulfillmentType: "stocked",
  supplierSku: null,
  upc: null,
  costPrice: null,
  retailPrice: null,
  weight: null,
  category1: null,
  category2: null,
  imageUrl: null,
  imageUrl2: null,
  imageUrl3: null,
  isRestricted: false,
  isActive: true,
  channels: [],
  listingTemplateId: null,
  templateFields: {},
  tags: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...overrides,
});

/** The product, link and variants a reconcile plan would store */
const stored = (plan: ReconcilePlan, product: Partial<SelectProduct> = {}): LinkedProduct => {
  const row = productRow({ ...(plan.product as Partial<SelectProduct>), ...product });
  return {
    product: row,
    template: null,
    link: {
      id: "link-1",
      productId: row.id,
      provider: "etsy",
      externalId: plan.externalId,
      metadata: plan.linkMetadata,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    },
    variants: plan.variants.flatMap((variant, i): SelectProductVariant[] =>
      variant.kind === "create"
        ? [
            {
              id: `variant-${i}`,
              organizationId: ORG,
              productId: row.id,
              sku: variant.values.sku ?? null,
              options: variant.values.options,
              price: variant.values.price ?? null,
              costPrice: null,
              supplierSku: null,
              printFileKey: null,
              printFileSha256: null,
              printFileSizeBytes: null,
              printFileName: null,
              printFileUploadedAt: null,
              supplierFileId: null,
              quantity: variant.values.quantity ?? 0,
              isActive: variant.values.isActive ?? true,
              position: variant.values.position ?? 0,
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-01T00:00:00Z",
            },
          ]
        : [],
    ),
  };
};

const reconcile = (id: string, data: Awaited<ReturnType<typeof fetchEtsy>>, existing: LinkedProduct | null = null, skuOwners = new Map<string, string>()) =>
  planReconcile({ organizationId: ORG, provider: "etsy", listing: data.listing, inventory: data.inventory, existing, skuOwners });

describe("channel sync", () => {
  const previousKey = process.env.ETSY_API_KEY;

  beforeEach(() => {
    process.env.ETSY_API_KEY = "testkeystring:testsecret";
    mswServer.use(
      http.get(`${API}/listings/:id`, ({ params }) =>
        HttpResponse.json(listings.results.find((l) => String(l.listing_id) === params.id)),
      ),
      http.get(`${API}/listings/:id/images`, ({ params }) =>
        HttpResponse.json({ results: [{ url_fullxfull: `https://img.test/${params.id}.jpg` }] }),
      ),
      http.get(`${API}/listings/:id/inventory`, ({ params }) => HttpResponse.json(INVENTORIES[params.id as string])),
    );
  });

  afterEach(() => {
    process.env.ETSY_API_KEY = previousKey;
  });

  describe("reconcile (Etsy to Mantle)", () => {
    test("creates the fox with a short name, made to order, and a variant per size and color", async () => {
      const plan = reconcile(FOX, await fetchEtsy(FOX));

      expect(plan.action).toBe("create");
      expect(plan.product).toMatchObject({
        organizationId: ORG,
        name: "Low-Poly Fox Sitting Desktop Figurine Statue",
        // The sizes' SKUs share the design's parent SKU
        sku: "3DP-FIG-FOX",
        unitPrice: "8.99",
        retailPrice: "8.99",
        currentQuantity: 999,
        fulfillmentType: "made_to_order",
        channels: ["etsy"],
      });
      expect(plan.variants).toHaveLength(16);

      const creates = plan.variants.flatMap((v) => (v.kind === "create" ? [v.values] : []));
      const small = creates.filter((v) => v.options.height === "6.096");
      const medium = creates.filter((v) => v.options.height === "10.2");
      // Small matches the product price, so it falls back to it
      expect(new Set(small.map((v) => v.price))).toEqual(new Set([null]));
      expect(new Set(medium.map((v) => v.price))).toEqual(new Set(["12.99"]));
      expect(new Set(small.map((v) => v.sku))).toEqual(new Set(["3DP-FIG-FOX-S"]));
      expect(new Set(medium.map((v) => v.sku))).toEqual(new Set(["3DP-FIG-FOX-M"]));
    });

    test("keeps Etsy-only listing fields on the link", async () => {
      const plan = reconcile(FOX, await fetchEtsy(FOX));

      expect(plan.linkMetadata).toMatchObject({
        title: "Low-Poly Fox Sitting Desktop Figurine Statue | Gift for Animal Lovers",
        materials: ["3D printed PLA plastic"],
        shippingProfileId: 195041399355,
        taxonomyId: 130,
        whoMade: "i_did",
        whenMade: "made_to_order",
        readinessStateId: 1402585206200,
      });
      expect((plan.linkMetadata.properties as Array<{ propertyId: number }>).map((p) => p.propertyId)).toEqual([
        47626759834, 200,
      ]);
    });

    test("gives a single-SKU listing its SKU and leaves every variant on the product price", async () => {
      const plan = reconcile(HUMMINGBIRD, await fetchEtsy(HUMMINGBIRD));

      expect(plan.product.sku).toBe("3DP-WALL-HUMBRD");
      const creates = plan.variants.flatMap((v) => (v.kind === "create" ? [v.values] : []));
      expect(creates.map((v) => v.price)).toEqual(Array(8).fill(null));
      expect(creates.filter((v) => v.isActive).map((v) => v.options.color)).toEqual(["Black", "White"]);
    });

    test("replaces an earlier import's listing-id SKU, long name and stock settings", async () => {
      const data = await fetchEtsy(DNA);
      const existing: LinkedProduct = {
        product: productRow({
          name: data.listing.title,
          sku: DNA,
          unitPrice: "13.99",
          retailPrice: "13.99",
          costPrice: "2.10",
          description: data.listing.description,
          imageUrl: `https://img.test/${DNA}.jpg`,
          channels: ["etsy"],
        }),
        template: null,
        link: {
          id: "link-1",
          productId: "product-1",
          provider: "etsy",
          externalId: DNA,
          metadata: { etsyUrl: "https://www.etsy.com/listing/1619036231", allImages: [], tags: ["old"] },
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-01T00:00:00Z",
        },
        variants: [],
      };

      const plan = reconcile(DNA, data, existing);

      expect(plan.action).toBe("update");
      expect(Object.fromEntries(plan.productChanges.map((c) => [c.field, c.to]))).toEqual({
        name: "DNA Double Helix Decoration",
        sku: "3DP-FIG-DNA",
        currentQuantity: 990,
        fulfillmentType: "made_to_order",
      });
      expect(plan.linkMetadata).not.toHaveProperty("etsyUrl");
      expect(plan.linkMetadata).not.toHaveProperty("allImages");
      expect(plan.linkChanges).toContain("tags");
      expect(plan.variants.filter((v) => v.kind === "create")).toHaveLength(16);
      // Costs never come from the channel
      expect(plan.product).not.toHaveProperty("costPrice");
      expect(plan.warnings).toEqual([]);
    });

    test("is a no-op once Mantle matches Etsy, and keeps a hand-shortened name", async () => {
      const data = await fetchEtsy(FOX);
      const first = reconcile(FOX, data);

      const again = reconcile(FOX, data, stored(first, { name: "Fox" }));

      expect(again.action).toBe("unchanged");
      expect(again.productChanges).toEqual([]);
      expect(again.variants.every((v) => v.kind === "unchanged")).toBe(true);
    });

    test("updates a changed variant and reports one Mantle has that Etsy does not", async () => {
      const data = await fetchEtsy(HUMMINGBIRD);
      const existing = stored(reconcile(HUMMINGBIRD, data));
      existing.variants[0] = { ...existing.variants[0]!, quantity: 5, costPrice: "1.50" };
      existing.variants.push({ ...existing.variants[1]!, id: "extra", options: { color: "Teal" } });

      const plan = reconcile(HUMMINGBIRD, data, existing);

      const update = plan.variants.find((v) => v.kind === "update");
      expect(update).toMatchObject({ options: { color: "Black" }, values: { quantity: 999 } });
      expect(update?.kind === "update" && update.values).not.toHaveProperty("costPrice");
      expect(plan.variants.find((v) => v.kind === "orphaned")).toMatchObject({ id: "extra" });
    });

    test("keeps the design's parent SKU when every color has its own SKU", async () => {
      const data = await fetchEtsy(HUMMINGBIRD);
      const perColor = {
        ...data,
        inventory: {
          ...data.inventory,
          variants: data.inventory.variants.map((v) => ({
            ...v,
            sku: `3DP-WALL-HUMBRD-${v.options.color!.slice(0, 3).toUpperCase()}`,
          })),
        },
      };

      const plan = reconcile(HUMMINGBIRD, perColor);

      expect(plan.product.sku).toBe("3DP-WALL-HUMBRD");
    });

    test("leaves the parent SKU unset when variants share no design code", async () => {
      const data = await fetchEtsy(HUMMINGBIRD);
      const unrelated = {
        ...data,
        inventory: {
          ...data.inventory,
          variants: data.inventory.variants.map((v, i) => ({ ...v, sku: i === 0 ? "3DP-A" : "3DP-B" })),
        },
      };

      expect(reconcile(HUMMINGBIRD, unrelated).product.sku).toBeNull();
    });

    test("leaves a SKU another product holds unset, with a warning", async () => {
      const plan = reconcile(HUMMINGBIRD, await fetchEtsy(HUMMINGBIRD), null, new Map([["3DP-WALL-HUMBRD", "other"]]));

      expect(plan.product.sku).toBeNull();
      expect(plan.warnings[0]).toContain("3DP-WALL-HUMBRD");
    });

    test("prints a readable dry-run diff", async () => {
      const output = formatReconcilePlan(reconcile(FOX, await fetchEtsy(FOX)));
      const lines = output.split("\n");

      expect(lines[0]).toBe("CREATE  Low-Poly Fox Sitting Desktop Figurine Statue | Gift for Animal Lovers (1423804501)");
      expect(output).toContain("name             -           Low-Poly Fox Sitting Desktop Figurine Statue");
      expect(output).toContain("fulfillmentType  -           made_to_order");
      expect(lines.some((l) => /create\s+10\.2 \/ Black\s+3DP-FIG-FOX-M\s+12\.99\s+999\s+yes/.test(l))).toBe(true);
      expect(lines.some((l) => /create\s+6\.096 \/ Orange\s+3DP-FIG-FOX-S\s+\(product\)\s+999\s+no/.test(l))).toBe(true);
      expect(output).toContain("! No cost price yet, so no margin");
    });
  });

  describe("push (Mantle to Etsy)", () => {
    const isSynced = () => true;

    test("has nothing to push right after a reconcile", async () => {
      const data = await fetchEtsy(FOX);
      const { product, link, variants } = stored(reconcile(FOX, data));

      const plan = planPush({ product, variants, linkMetadata: link.metadata ?? {}, ...data, isSynced });

      expect(plan.listingUpdate).toBeNull();
      expect(plan.inventory).toBeNull();
    });

    test("moves every variant on the product price when it changes, and only those", async () => {
      const data = await fetchEtsy(FOX);
      const { product, link, variants } = stored(reconcile(FOX, data), { unitPrice: "9.49" });

      const plan = planPush({ product, variants, linkMetadata: link.metadata ?? {}, ...data, isSynced });

      expect(plan.inventory).toHaveLength(16);
      expect(plan.inventoryChanges).toHaveLength(8);
      expect(plan.inventoryChanges.every((c) => c.options.height === "6.096")).toBe(true);
      expect(plan.inventoryChanges[0]?.fields).toEqual([{ field: "price", from: 8.99, to: 9.49 }]);
      expect(new Set(plan.inventory?.filter((v) => v.options.height === "10.2").map((v) => v.price))).toEqual(new Set([12.99]));
    });

    test("keeps the channel's value for a field that is not synced", async () => {
      const data = await fetchEtsy(FOX);
      const { product, link, variants } = stored(reconcile(FOX, data), { unitPrice: "9.49" });

      const plan = planPush({
        product,
        variants,
        linkMetadata: link.metadata ?? {},
        ...data,
        isSynced: (field) => field !== "price",
      });

      expect(plan.inventory).toBeNull();
    });

    test("pushes the link's channel title, not the short product name", async () => {
      const data = await fetchEtsy(FOX);
      const { product, link, variants } = stored(reconcile(FOX, data));

      const plan = planPush({
        product,
        variants,
        linkMetadata: { ...link.metadata, title: "Low-Poly Fox Figurine | New Title" },
        ...data,
        isSynced,
      });

      expect(product.name).toBe("Low-Poly Fox Sitting Desktop Figurine Statue");
      expect(plan.listingUpdate).toEqual({ externalId: FOX, title: "Low-Poly Fox Figurine | New Title" });
    });

    test("skips the inventory of a product not yet reconciled", async () => {
      const data = await fetchEtsy(FOX);

      const plan = planPush({
        product: productRow({ name: data.listing.title, unitPrice: "8.99", description: data.listing.description }),
        variants: [],
        linkMetadata: { title: data.listing.title },
        ...data,
        isSynced,
      });

      expect(plan.inventory).toBeNull();
      expect(plan.warnings[0]).toContain("no variants");
    });
  });

  describe("variant price fallback", () => {
    test("a variant without its own price or cost uses the product's", () => {
      expect(effectiveAmount(null, "8.99")).toBe(8.99);
      expect(effectiveAmount("12.99", "8.99")).toBe(12.99);
      expect(effectiveAmount(null, null)).toBeNull();
    });

    test("a product without variants sells as one default variant", () => {
      expect(
        toChannelVariants(productRow({ sku: "3DP-ONE", unitPrice: "5.00", currentQuantity: 4 }), []),
      ).toEqual([{ sku: "3DP-ONE", options: {}, price: 5, quantity: 4, isActive: true }]);
    });

    test("a variant with no price anywhere is refused", () => {
      const variant: SelectProductVariant = {
        id: "variant-1",
        organizationId: ORG,
        productId: "product-1",
        sku: null,
        options: { color: "Black" },
        price: null,
        costPrice: null,
        supplierSku: null,
        printFileKey: null,
        printFileSha256: null,
        printFileSizeBytes: null,
        printFileName: null,
        printFileUploadedAt: null,
        supplierFileId: null,
        quantity: 1,
        isActive: true,
        position: 0,
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      };

      expect(() => toChannelVariants(productRow({ name: "Fox" }), [variant])).toThrow("has no price");
      expect(toChannelVariants(productRow({ unitPrice: "7.00" }), [variant])[0]?.price).toBe(7);
    });
  });

  test("shortName keeps the part before the first bar", () => {
    expect(shortName("DNA Double Helix Decoration | Tabletop Desk Decor | Science & Biology Gifts")).toBe(
      "DNA Double Helix Decoration",
    );
    expect(shortName("Bee Nature Wall Art")).toBe("Bee Nature Wall Art");
  });

  test("renderTable pads columns", () => {
    expect(renderTable(["A", "Bee"], [["long", "x"]])).toBe("A     Bee\n----  ---\nlong  x");
  });
});
