import { describe, expect, test } from "bun:test";

import { etsyPropertiesOf, fromEtsyInventory } from "lib/channels/etsy/inventory";
import { planReconcile } from "lib/channels/reconcile";
import {
  applyReconcilePlan,
  loadForeignLinks,
  loadLinkedProducts,
  loadSkuOwners,
  loadUnlinkedProducts,
} from "lib/channels/store";
import { setupTestContext } from "test/setup/testContext";

import listings from "../fixtures/etsy/listings.json";
import fox from "../fixtures/etsy/inventory-1423804501.json";

import type { EtsyInventory } from "lib/channels/etsy/types";
import type { ChannelInventory, ChannelListing } from "lib/channels/types";

const ORG = "org-mf";
const FOX = "1423804501";
const owner = { id: "user-mf", name: "Owner" };

const listing = (): ChannelListing => {
  const raw = listings.results[0]!;
  return {
    externalId: FOX,
    title: raw.title,
    description: raw.description,
    state: raw.state,
    price: 8.99,
    currency: "USD",
    quantity: raw.quantity,
    url: raw.url,
    tags: raw.tags,
    imageUrls: ["https://img.test/fox.jpg"],
    sectionId: null,
    isMadeToOrder: true,
    metadata: { title: raw.title, tags: raw.tags, taxonomyId: raw.taxonomy_id },
  };
};

const inventory = (): ChannelInventory => ({
  variants: fromEtsyInventory(fox as EtsyInventory),
  metadata: { properties: etsyPropertiesOf(fox as EtsyInventory) },
});

describe("Etsy reconcile into the catalog", () => {
  const ctx = setupTestContext();

  const plan = async () =>
    planReconcile({
      organizationId: ORG,
      provider: "etsy",
      listing: listing(),
      inventory: inventory(),
      existing: (await loadLinkedProducts(ctx.db, ORG, "etsy")).get(FOX) ?? null,
      skuOwners: await loadSkuOwners(ctx.db, ORG),
    });

  test("writes the product, its link and its variants, then has nothing left to do", async () => {
    const productId = await applyReconcilePlan(ctx.db, ORG, "etsy", await plan());

    const linked = (await loadLinkedProducts(ctx.db, ORG, "etsy")).get(FOX);
    expect(linked?.product).toMatchObject({
      id: productId,
      name: "Low-Poly Fox Sitting Desktop Figurine Statue",
      unitPrice: "8.99",
      fulfillmentType: "made_to_order",
      channels: ["etsy"],
    });
    expect(linked?.link.metadata).toMatchObject({ title: listing().title, taxonomyId: 130 });
    expect(linked?.variants).toHaveLength(16);
    expect(linked?.variants[0]).toMatchObject({
      organizationId: ORG,
      sku: "3DP-FIG-FOX-M",
      options: { height: "10.2", color: "Black" },
      price: "12.99",
      quantity: 999,
      isActive: true,
      position: 0,
    });

    const again = await plan();
    expect(again.action).toBe("unchanged");
  });

  test("keeps a variant's cost through a later reconcile", async () => {
    await applyReconcilePlan(ctx.db, ORG, "etsy", await plan());
    await ctx.pool.query("update product_variant set cost_price = 2.40, quantity = 1 where sku = '3DP-FIG-FOX-S'");

    const next = await plan();
    expect(next.action).toBe("update");
    await applyReconcilePlan(ctx.db, ORG, "etsy", next);

    const { rows } = await ctx.pool.query<{ cost_price: string; quantity: number }>(
      "select cost_price, quantity from product_variant where sku = '3DP-FIG-FOX-S'",
    );
    expect(rows).toHaveLength(8);
    expect(rows.every((r) => r.cost_price === "2.40" && r.quantity === 999)).toBe(true);
  });

  test("members read the variants through GraphQL, with null prices following the product", async () => {
    await applyReconcilePlan(ctx.db, ORG, "etsy", await plan());

    const result = await ctx.graphqlAs(owner, [ORG]).execute<{
      products: { nodes: Array<{ unitPrice: string; productVariants: { nodes: Array<{ sku: string; price: string | null; position: number }> } }> };
    }>(`{ products { nodes { unitPrice productVariants { nodes { sku price position } } } } }`);

    expect(result.errors).toBeUndefined();
    const [product] = result.data?.products.nodes ?? [];
    expect(product?.unitPrice).toBe("8.99");
    const variants = [...(product?.productVariants.nodes ?? [])].sort((a, b) => a.position - b.position);
    expect(variants).toHaveLength(16);
    expect(variants[0]).toEqual({ sku: "3DP-FIG-FOX-M", price: "12.99", position: 0 });
    expect(variants.at(-1)).toEqual({ sku: "3DP-FIG-FOX-S", price: null, position: 15 });
  });

  test("finds listings another workspace already links, and products flagged without a listing", async () => {
    await applyReconcilePlan(ctx.db, "org-other", "etsy", await plan());
    await ctx.pool.query(
      "insert into product (organization_id, name, unit_price, channels) values ($1, 'Bee', 14.99, '{etsy}'), ($1, 'Off', 1, '{}')",
      [ORG],
    );

    expect(await loadForeignLinks(ctx.db, ORG, "etsy", [FOX])).toEqual(new Set([FOX]));
    expect((await loadUnlinkedProducts(ctx.db, ORG, "etsy")).map((p) => p.product.name)).toEqual(["Bee"]);
  });
});
