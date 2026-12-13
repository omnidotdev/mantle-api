import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { listingTemplateTable, productTable, productVariantTable } from "lib/db/schema";
import { parseProductManifest } from "lib/productImport/manifest";
import { planProductImport } from "lib/productImport/plan";
import { applyProductImport, loadImportState } from "lib/productImport/store";
import { setupTestContext } from "test/setup/testContext";

/**
 * `bun import:products`: a manifest creates products and variants, a rerun
 * changes nothing, an edit changes only what it names, and only the
 * workspace's own products and templates are read
 */

const ORG = "org-mf";
const OTHER = "org-other";

const manifest = (overrides: Record<string, unknown> = {}) =>
  parseProductManifest({
    defaults: {
      fulfillmentType: "made_to_order",
      channels: ["etsy"],
      unitPrice: 14,
      listingTemplate: "Zodiac Keychains",
      variants: [
        { options: { color: "Black" }, quantity: 10 },
        { options: { color: "White" }, quantity: 10 },
      ],
    },
    products: [
      {
        sku: "3DP-KEY-ZOD-LEO",
        name: "Leo Keychain",
        description: "Bold and bright.",
        templateFields: { sign: "Leo" },
        ...overrides,
      },
    ],
  });

describe("product import", () => {
  const ctx = setupTestContext();

  const seedTemplate = async (organizationId = ORG) => {
    const [template] = await ctx.db
      .insert(listingTemplateTable)
      .values({
        organizationId,
        name: "Zodiac Keychains",
        description: "{{description}} A {{sign}} keychain.",
      })
      .returning();
    return template!;
  };

  const run = async (products = manifest(), organizationId = ORG) => {
    const state = await loadImportState(ctx.db, organizationId, products.map((p) => p.sku));
    const plans = planProductImport({ organizationId, manifest: products, ...state });
    await applyProductImport(ctx.db, organizationId, plans);
    return plans;
  };

  test("creates the product and its variants, then a rerun changes nothing", async () => {
    const template = await seedTemplate();
    const [plan] = await run();
    expect(plan!.action).toBe("create");

    const [product] = await ctx.db.select().from(productTable).where(eq(productTable.organizationId, ORG));
    expect(product).toMatchObject({
      name: "Leo Keychain",
      sku: "3DP-KEY-ZOD-LEO",
      unitPrice: "14.00",
      fulfillmentType: "made_to_order",
      channels: ["etsy"],
      listingTemplateId: template.id,
      templateFields: { sign: "Leo" },
    });

    const variants = await ctx.db
      .select()
      .from(productVariantTable)
      .where(eq(productVariantTable.productId, product!.id))
      .orderBy(productVariantTable.position);
    expect(variants.map((v) => [v.organizationId, v.sku, v.options, v.quantity, v.position])).toEqual([
      [ORG, "3DP-KEY-ZOD-LEO", { color: "Black" }, 10, 0],
      [ORG, "3DP-KEY-ZOD-LEO", { color: "White" }, 10, 1],
    ]);

    const [again] = await run();
    expect(again!.action).toBe("unchanged");
  });

  test("an edit changes only what it names and adds new variants", async () => {
    await seedTemplate();
    await run();

    const [plan] = await run(
      manifest({
        unitPrice: "16",
        variants: [
          { options: { color: "Black" }, quantity: 10 },
          { options: { color: "White" }, quantity: 10 },
          { options: { color: "Pink" }, quantity: 5 },
        ],
      }),
    );
    expect(plan!.changes).toEqual([{ field: "unitPrice", from: "14.00", to: "16.00" }]);
    expect(plan!.variants.map((v) => v.kind)).toEqual(["unchanged", "unchanged", "create"]);

    const [product] = await ctx.db.select().from(productTable);
    expect(product!.unitPrice).toBe("16.00");
    expect(product!.description).toBe("Bold and bright.");
    const variants = await ctx.db.select().from(productVariantTable);
    expect(variants).toHaveLength(3);
  });

  test("reads only the workspace's own products and templates", async () => {
    await seedTemplate(OTHER);
    await ctx.db.insert(productTable).values({ organizationId: OTHER, name: "Theirs", sku: "3DP-KEY-ZOD-LEO" });

    const state = await loadImportState(ctx.db, ORG, ["3DP-KEY-ZOD-LEO"]);
    expect(state.existing.size).toBe(0);
    expect(state.templates).toEqual([]);

    const [plan] = planProductImport({ organizationId: ORG, manifest: manifest(), ...state });
    expect(plan!.errors).toEqual(['No listing template named "Zodiac Keychains" in this workspace']);
  });

  test("refuses to apply a plan with errors, writing nothing", async () => {
    const products = manifest();
    const state = await loadImportState(ctx.db, ORG, products.map((p) => p.sku));
    const plans = planProductImport({ organizationId: ORG, manifest: products, ...state });

    await expect(applyProductImport(ctx.db, ORG, plans)).rejects.toThrow("has errors");
    expect(await ctx.db.select().from(productTable)).toEqual([]);
  });
});
