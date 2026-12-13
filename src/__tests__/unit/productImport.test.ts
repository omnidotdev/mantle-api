import { describe, expect, test } from "bun:test";

import { formatProductImportPlan } from "lib/channels/diffTable";
import { ManifestError, parseProductManifest } from "lib/productImport/manifest";
import { planProductImport } from "lib/productImport/plan";

import type { ExistingProduct, PlannerTemplate } from "lib/productImport/plan";

const ORG = "org-mf";

const template = (overrides: Partial<PlannerTemplate> = {}): PlannerTemplate => ({
  id: "6f1c3c1e-0000-4000-8000-000000000001",
  organizationId: ORG,
  name: "Zodiac Keychains",
  description: "{{description}}\n\nA {{sign}} keychain, printed to order.",
  tags: ["{{sign}} keychain", "zodiac"],
  materials: ["PLA"],
  channelDefaults: {},
  ...overrides,
});

const existing = (overrides: Partial<ExistingProduct["product"]> = {}, variants: ExistingProduct["variants"] = []): ExistingProduct => ({
  product: {
    id: "a0000000-0000-4000-8000-000000000001",
    organizationId: ORG,
    name: "Leo Keychain",
    description: null,
    sku: "3DP-KEY-ZOD-LEO",
    unitPrice: "14.00",
    costPrice: null,
    retailPrice: null,
    weight: null,
    category1: null,
    category2: null,
    fulfillmentType: "made_to_order",
    channels: ["etsy"],
    listingTemplateId: null,
    templateFields: {},
    tags: [],
    isActive: true,
    currentQuantity: 0,
    supplierSku: null,
    upc: null,
    ...overrides,
  },
  variants,
});

const variantRow = (overrides: Partial<ExistingProduct["variants"][number]> = {}): ExistingProduct["variants"][number] => ({
  id: "b0000000-0000-4000-8000-000000000001",
  sku: "3DP-KEY-ZOD-LEO",
  options: { color: "Black" },
  price: null,
  costPrice: null,
  supplierSku: null,
  quantity: 10,
  isActive: true,
  position: 0,
  ...overrides,
});

describe("parseProductManifest", () => {
  test("merges defaults into each product, the product's own keys winning", () => {
    const [leo, virgo] = parseProductManifest({
      defaults: {
        fulfillmentType: "made_to_order",
        channels: ["etsy"],
        unitPrice: 14,
        variants: [{ options: { color: "Black" }, quantity: 10 }],
      },
      products: [
        { sku: "3DP-KEY-ZOD-LEO", name: "Leo Keychain" },
        { sku: "3DP-KEY-ZOD-VIRGO", name: "Virgo Keychain", unitPrice: "16.5" },
      ],
    });

    expect(leo!.fields).toEqual({
      name: "Leo Keychain",
      fulfillmentType: "made_to_order",
      channels: ["etsy"],
      unitPrice: "14.00",
    });
    expect(virgo!.fields.unitPrice).toBe("16.50");
    expect(leo!.variants).toEqual([
      { options: { color: "Black" }, fields: { quantity: 10 }, position: 0 },
    ]);
  });

  test("keeps a variant's own SKU, leaving the rest to the product's", () => {
    const [bee] = parseProductManifest({
      products: [
        {
          sku: "3DP-WALL-BEE",
          name: "Bee Wall Art",
          variants: [
            { options: { size: "Small" } },
            { options: { size: "Medium" }, sku: "3DP-WALL-BEE-M", price: 39 },
          ],
        },
      ],
    });

    expect(bee!.variants[0]!.fields).toEqual({});
    expect(bee!.variants[1]!.fields).toEqual({ sku: "3DP-WALL-BEE-M", price: "39.00" });
    expect(bee!.variants[1]!.position).toBe(1);
  });

  test("builds a variant's SKU from skuCodes, in the codes' order", () => {
    const [fox] = parseProductManifest({
      skuCodes: {
        size: { Small: "S", Medium: "M" },
        color: { Black: "BLK", Red: "RED" },
      },
      products: [
        {
          sku: "3DP-FIG-FOX",
          name: "Fox Figurine",
          variants: [
            { options: { color: "Red", size: "Small" } },
            { options: { color: "Black", size: "Medium" }, sku: "OWN-SKU" },
            { options: { color: "Black", finish: "Matte" } },
          ],
        },
      ],
    });

    expect(fox!.variants.map((v) => v.fields.sku)).toEqual([
      "3DP-FIG-FOX-S-RED",
      "OWN-SKU",
      "3DP-FIG-FOX-BLK",
    ]);
  });

  test("names an option value skuCodes has no code for", () => {
    expect(() =>
      parseProductManifest({
        skuCodes: { color: { Black: "BLK" } },
        products: [{ sku: "A", name: "A", variants: [{ options: { color: "Teal" } }] }],
      }),
    ).toThrow('products[0].variants[0]: no SKU code for color "Teal" in skuCodes');
    expect(() => parseProductManifest({ skuCodes: { color: ["BLK"] }, products: [] })).toThrow(
      "skuCodes.color: must be an object of codes by option value (letters and digits)",
    );
  });

  test("reads a template by name, kept apart from the product's columns", () => {
    const [leo] = parseProductManifest({
      products: [
        {
          sku: "3DP-KEY-ZOD-LEO",
          name: "Leo Keychain",
          listingTemplate: "Zodiac Keychains",
          templateFields: { sign: "Leo" },
          tags: ["leo gift"],
        },
      ],
    });

    expect(leo!.listingTemplate).toBe("Zodiac Keychains");
    expect(leo!.fields).toEqual({
      name: "Leo Keychain",
      templateFields: { sign: "Leo" },
      tags: ["leo gift"],
    });
  });

  test("names every problem at once, with where it is", () => {
    let error: unknown;
    try {
      parseProductManifest({
        products: [
          { sku: "A", name: "A", unitprice: 3 },
          { sku: "A", name: "Again" },
          { name: "No SKU" },
          { sku: "B", name: "B", fulfillmentType: "shipped", unitPrice: -1 },
          {
            sku: "C",
            name: "C",
            variants: [{ options: { color: "Black" } }, { options: { color: "Black" } }],
          },
          { sku: "D", name: "D", templateFields: { sign: 5 }, channels: "etsy" },
        ],
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ManifestError);
    const problems = (error as ManifestError).problems.join("\n");
    expect(problems).toContain('products[0]: unknown key "unitprice"');
    expect(problems).toContain('products[1]: SKU "A" is listed twice');
    expect(problems).toContain("products[2]: sku is required");
    expect(problems).toContain("products[3].fulfillmentType: must be one of stocked, dropship, made_to_order");
    expect(problems).toContain("products[3].unitPrice: must be an amount of 0 or more");
    expect(problems).toContain("products[4].variants[1]: options repeat variants[0]");
    expect(problems).toContain("products[5].templateFields: must be an object of strings");
    expect(problems).toContain("products[5].channels: must be a list of strings");
  });

  test("needs options on every variant of a product with several", () => {
    expect(() =>
      parseProductManifest({
        products: [{ sku: "A", name: "A", variants: [{ options: {} }, { options: { color: "Red" } }] }],
      }),
    ).toThrow("products[0].variants[0]: options are required when a product has several variants");
  });
});

describe("planProductImport", () => {
  const parse = (products: unknown[], defaults?: unknown) =>
    parseProductManifest(defaults ? { defaults, products } : { products });

  test("creates a missing product with its variants and template", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([
        {
          sku: "3DP-KEY-ZOD-LEO",
          name: "Leo Keychain",
          description: "Bold and bright.",
          unitPrice: 14,
          channels: ["etsy"],
          listingTemplate: "Zodiac Keychains",
          templateFields: { sign: "Leo" },
          variants: [
            { options: { color: "Black" }, quantity: 10 },
            { options: { color: "White" }, quantity: 10 },
          ],
        },
      ]),
      existing: new Map(),
      templates: [template()],
    });

    expect(plan!.action).toBe("create");
    expect(plan!.errors).toEqual([]);
    expect(plan!.listingTemplate).toBe("Zodiac Keychains");
    expect(formatProductImportPlan(plan!)).toMatch(/listingTemplate\s+Zodiac Keychains/);
    expect(plan!.values).toMatchObject({
      name: "Leo Keychain",
      sku: "3DP-KEY-ZOD-LEO",
      unitPrice: "14.00",
      listingTemplateId: template().id,
      templateFields: { sign: "Leo" },
    });
    expect(plan!.variants).toEqual([
      {
        kind: "create",
        options: { color: "Black" },
        values: { sku: "3DP-KEY-ZOD-LEO", options: { color: "Black" }, quantity: 10, position: 0 },
      },
      {
        kind: "create",
        options: { color: "White" },
        values: { sku: "3DP-KEY-ZOD-LEO", options: { color: "White" }, quantity: 10, position: 1 },
      },
    ]);
  });

  test("changes only the fields the manifest sets, and leaves the rest", () => {
    const current = existing({ description: "Kept", unitPrice: "12.00" }, [
      variantRow(),
      variantRow({ id: "b0000000-0000-4000-8000-000000000009", options: { color: "Gold" }, position: 5 }),
    ]);
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([
        {
          sku: "3DP-KEY-ZOD-LEO",
          name: "Leo Keychain",
          unitPrice: "14",
          variants: [{ options: { color: "Black" }, quantity: 10 }, { options: { color: "White" } }],
        },
      ]),
      existing: new Map([["3DP-KEY-ZOD-LEO", current]]),
      templates: [],
    });

    expect(plan!.action).toBe("update");
    expect(plan!.changes).toEqual([{ field: "unitPrice", from: "12.00", to: "14.00" }]);
    expect(plan!.values).toEqual({ unitPrice: "14.00" });
    expect(plan!.variants.map((v) => v.kind)).toEqual(["unchanged", "create"]);
    expect(plan!.variants[1]).toEqual({
      kind: "create",
      options: { color: "White" },
      values: { sku: "3DP-KEY-ZOD-LEO", options: { color: "White" }, quantity: 0, position: 1 },
    });
    expect(plan!.untouchedVariants).toEqual(["Gold"]);
  });

  test("updates a variant whose listed fields differ, matching options in any key order", () => {
    const current = existing({}, [
      variantRow({ options: { size: "Small", color: "Black" }, price: "20.00", quantity: 3, position: 2 }),
    ]);
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([
        {
          sku: "3DP-KEY-ZOD-LEO",
          name: "Leo Keychain",
          variants: [{ options: { color: "Black", size: "Small" }, price: "20", quantity: 10 }],
        },
      ]),
      existing: new Map([["3DP-KEY-ZOD-LEO", current]]),
      templates: [],
    });

    expect(plan!.action).toBe("update");
    expect(plan!.changes).toEqual([]);
    expect(plan!.variants[0]).toMatchObject({
      kind: "update",
      id: variantRow().id,
      values: { quantity: 10, position: 0 },
      changes: [
        { field: "quantity", from: 3, to: 10 },
        { field: "position", from: 2, to: 0 },
      ],
    });
  });

  test("leaves an existing variant's SKU alone unless the manifest names one", () => {
    const current = existing({}, [variantRow({ sku: "LEGACY-LEO-BLK" })]);
    const plan = (variant: Record<string, unknown>) =>
      planProductImport({
        organizationId: ORG,
        manifest: parse([{ sku: "3DP-KEY-ZOD-LEO", name: "Leo Keychain", variants: [variant] }]),
        existing: new Map([["3DP-KEY-ZOD-LEO", current]]),
        templates: [],
      })[0]!.variants[0]!;

    expect(plan({ options: { color: "Black" } }).kind).toBe("unchanged");
    expect(plan({ options: { color: "Black" }, sku: "3DP-KEY-ZOD-LEO" })).toMatchObject({
      kind: "update",
      changes: [{ field: "sku", from: "LEGACY-LEO-BLK", to: "3DP-KEY-ZOD-LEO" }],
    });
  });

  test("is unchanged when everything already matches", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([
        {
          sku: "3DP-KEY-ZOD-LEO",
          name: "Leo Keychain",
          unitPrice: 14,
          channels: ["etsy"],
          variants: [{ options: { color: "Black" }, quantity: 10 }],
        },
      ]),
      existing: new Map([["3DP-KEY-ZOD-LEO", existing({}, [variantRow()])]]),
      templates: [],
    });

    expect(plan!.action).toBe("unchanged");
  });

  test("fails a product whose template is unknown or that cannot fill it", () => {
    const plans = planProductImport({
      organizationId: ORG,
      manifest: parse([
        { sku: "A", name: "A", listingTemplate: "Nope" },
        { sku: "B", name: "B", listingTemplate: "Zodiac Keychains" },
      ]),
      existing: new Map(),
      templates: [template(), template({ id: "x", organizationId: "org-other", name: "Nope" })],
    });

    expect(plans[0]!.errors).toEqual(['No listing template named "Nope" in this workspace']);
    expect(plans[1]!.errors).toEqual([
      'Listing template "Zodiac Keychains" needs {{description}}, {{sign}}, which the product does not set',
    ]);
  });

  test("checks the template against the merged product, so stored fields count", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([{ sku: "3DP-KEY-ZOD-LEO", name: "Leo Keychain", listingTemplate: "Zodiac Keychains" }]),
      existing: new Map([
        ["3DP-KEY-ZOD-LEO", existing({ description: "Bold and bright.", templateFields: { sign: "Leo" } })],
      ]),
      templates: [template()],
    });

    expect(plan!.errors).toEqual([]);
    expect(plan!.changes).toEqual([{ field: "listingTemplate", from: null, to: "Zodiac Keychains" }]);
  });

  test("warns about a SKU too long for Etsy", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([
        {
          sku: "3DP-KEY-ZOD-SAGITTARIUS-DELUXE",
          name: "A",
          channels: ["etsy"],
          unitPrice: 14,
          variants: [{ options: { color: "Black" }, sku: "3DP-KEY-ZOD-SAGITTARIUS-DELUXE-BLK", quantity: 1 }],
        },
      ]),
      existing: new Map(),
      templates: [],
    });

    expect(plan!.warnings).toEqual(["Black: SKU 3DP-KEY-ZOD-SAGITTARIUS-DELUXE-BLK is over Etsy's 32 characters"]);
  });

  test("warns when a channel product has nothing to sell or no price", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parse([
        { sku: "A", name: "A", channels: ["etsy"], variants: [{ options: { color: "Black" } }] },
      ]),
      existing: new Map(),
      templates: [],
    });

    expect(plan!.warnings).toEqual([
      "Black: quantity 0, so channels cannot sell it",
      "Black: no price (set unitPrice or the variant's price)",
    ]);
  });
});

describe("formatProductImportPlan", () => {
  test("shows a new product's values, its variants, warnings and errors", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parseProductManifest({
        products: [
          {
            sku: "3DP-KEY-ZOD-LEO",
            name: "Leo Keychain",
            channels: ["etsy"],
            listingTemplate: "Nope",
            variants: [{ options: { color: "Black" }, quantity: 10 }],
          },
        ],
      }),
      existing: new Map(),
      templates: [],
    });

    const text = formatProductImportPlan(plan!);
    expect(text).toContain("CREATE  Leo Keychain (3DP-KEY-ZOD-LEO)");
    expect(text).toMatch(/channels\s+etsy/);
    expect(text).toMatch(/create\s+Black\s+3DP-KEY-ZOD-LEO\s+\(product\)\s+10/);
    expect(text).toContain("! Black: no price (set unitPrice or the variant's price)");
    expect(text).toContain('x No listing template named "Nope" in this workspace');
  });

  test("shows an update's changes and the variants it leaves", () => {
    const [plan] = planProductImport({
      organizationId: ORG,
      manifest: parseProductManifest({
        products: [{ sku: "3DP-KEY-ZOD-LEO", name: "Leo Keychain", unitPrice: 16, variants: [{ options: { color: "Black" }, quantity: 12 }] }],
      }),
      existing: new Map([
        ["3DP-KEY-ZOD-LEO", existing({}, [variantRow(), variantRow({ id: "b0000000-0000-4000-8000-000000000002", options: { color: "Gold" } })])],
      ]),
      templates: [],
    });

    const text = formatProductImportPlan(plan!);
    expect(text).toContain("UPDATE  Leo Keychain (3DP-KEY-ZOD-LEO)");
    expect(text).toMatch(/unitPrice\s+14.00\s+16.00/);
    expect(text).toContain("quantity: 10 -> 12");
    expect(text).toContain("Not in the manifest, left as is: Gold");
  });
});
