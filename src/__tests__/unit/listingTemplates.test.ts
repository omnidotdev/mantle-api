import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HttpResponse, http } from "msw";

import { buildDraft } from "lib/channels/draft";
import etsyProvider from "lib/channels/etsy";
import { planPush } from "lib/channels/push";
import { planReconcile } from "lib/channels/reconcile";
import { createSectionResolver } from "lib/channels/sections";
import { ListingTemplateError, renderListing, renderProductListing, templateSection } from "lib/listingTemplates/render";
import { mswServer } from "test/setup/mswServer";

import type { SyncField } from "lib/channels/push";
import type { ChannelInventory, ChannelListing, ChannelProvider, ChannelSection } from "lib/channels/types";
import type { SelectListingTemplate } from "lib/db/schema/listingTemplate.table";
import type { SelectProduct } from "lib/db/schema/product.table";

const ORG = "org-a";
const TEMPLATE_ID = "template-1";

const productRow = (overrides: Partial<SelectProduct> = {}): SelectProduct => ({
  id: "product-1",
  organizationId: ORG,
  name: "Leo Keychain",
  description: "Roar into the season.",
  sku: "KEY-LEO",
  unitPrice: "12.00",
  currentQuantity: 5,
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
  channels: ["etsy"],
  listingTemplateId: TEMPLATE_ID,
  templateFields: { sign: "Leo" },
  tags: ["leo", "lion gift"],
  collections: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...overrides,
});

const templateRow = (overrides: Partial<SelectListingTemplate> = {}): SelectListingTemplate => ({
  id: TEMPLATE_ID,
  organizationId: ORG,
  name: "Zodiac keychain",
  description: "{{description}}\n\nA {{ sign }} keychain for {{name}} fans.",
  tags: ["{{sign}} keychain", "Leo", "zodiac gift"],
  materials: ["PLA"],
  channelDefaults: { etsy: { taxonomyId: 1027, shippingProfileId: 195041399355, shopSection: "Keychains" } },
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
  ...overrides,
});

const listing = (overrides: Partial<ChannelListing> = {}): ChannelListing => ({
  externalId: "111",
  title: "Leo Keychain",
  description: "Old copy",
  state: "active",
  price: 12,
  currency: "USD",
  quantity: 5,
  url: null,
  tags: ["old"],
  imageUrls: [],
  sectionId: null,
  isMadeToOrder: false,
  metadata: { materials: ["Resin"] },
  ...overrides,
});

const inventory: ChannelInventory = {
  variants: [{ sku: "KEY-LEO", options: {}, price: 12, quantity: 5, isActive: true }],
  metadata: {},
};

const allSynced = (_: SyncField) => true;

const push = (args: Partial<Parameters<typeof planPush>[0]> = {}) =>
  planPush({
    product: productRow(),
    variants: [],
    linkMetadata: { tags: ["link tag"], materials: ["Link material"] },
    listing: listing(),
    inventory,
    isSynced: allSynced,
    template: templateRow(),
    maxTags: 13,
    ...args,
  });

describe("listing templates", () => {
  describe("render", () => {
    test("fills name, description and template fields, with whitespace inside the braces", () => {
      const rendered = renderListing({ product: productRow(), template: templateRow() });

      expect(rendered.description).toBe("Roar into the season.\n\nA Leo keychain for Leo Keychain fans.");
      expect(rendered.materials).toEqual(["PLA"]);
      expect(rendered.channelDefaults.etsy?.taxonomyId).toBe(1027);
    });

    test("puts the product's tags first, then the template's, deduplicated case-insensitively", () => {
      const rendered = renderListing({
        product: productRow({ tags: [" leo ", "lion gift", "LION GIFT", ""] }),
        template: templateRow(),
      });

      expect(rendered.tags).toEqual(["leo", "lion gift", "Leo keychain", "zodiac gift"]);
    });

    test("throws naming every placeholder the product does not fill", () => {
      const template = templateRow({
        description: "{{description}} {{ sign }} {{element}}",
        tags: ["{{planet}}", "{{element}}"],
      });
      const run = () => renderListing({ product: productRow({ description: null }), template });

      expect(run).toThrow(ListingTemplateError);
      try {
        run();
      } catch (err) {
        expect((err as ListingTemplateError).missing).toEqual(["description", "element", "planet"]);
        expect((err as Error).message).toContain("{{element}}");
      }
    });

    test("treats a blank template field as missing", () => {
      expect(() =>
        renderListing({ product: productRow({ templateFields: { sign: "  " } }), template: templateRow() }),
      ).toThrow(ListingTemplateError);
    });

    test("leaves materials to the caller when the template sets none", () => {
      expect(renderListing({ product: productRow(), template: templateRow({ materials: null }) }).materials).toBeNull();
    });

    test("refuses a template from another workspace", () => {
      expect(() => renderProductListing(productRow(), templateRow({ organizationId: "org-b" }))).toThrow(
        "not in its workspace",
      );
      expect(() => renderProductListing(productRow(), null)).toThrow("not in its workspace");
      expect(renderProductListing(productRow({ listingTemplateId: null }), null)).toBeNull();
    });

    test("reads the template's shop section per channel", () => {
      expect(templateSection(templateRow(), "etsy")).toBe("Keychains");
      expect(templateSection(templateRow(), "shopify")).toBeNull();
      expect(templateSection(null, "etsy")).toBeNull();
    });
  });

  describe("push", () => {
    test("pushes the rendered description, tags and template materials, ignoring the link's", () => {
      const plan = push();

      expect(plan.listingUpdate).toMatchObject({
        description: "Roar into the season.\n\nA Leo keychain for Leo Keychain fans.",
        tags: ["leo", "lion gift", "Leo keychain", "zodiac gift"],
        materials: ["PLA"],
      });
      expect(plan.warnings).toEqual([]);
    });

    test("keeps the channel's materials when the template sets none", () => {
      const plan = push({ template: templateRow({ materials: null }) });

      expect(plan.listingUpdate?.materials).toBeUndefined();
      expect(plan.listingChanges.map((c) => c.field)).not.toContain("materials");
    });

    test("caps tags to the channel's limit and names the dropped ones", () => {
      const tags = Array.from({ length: 15 }, (_, i) => `tag ${i + 1}`);
      const plan = push({ product: productRow({ tags }) });

      expect(plan.listingUpdate?.tags).toHaveLength(13);
      expect(plan.warnings).toEqual([expect.stringContaining("tag 14, tag 15")]);
    });

    test("has nothing to push once the listing matches the rendered copy", () => {
      const rendered = renderListing({ product: productRow(), template: templateRow() });
      const plan = push({
        listing: listing({
          description: rendered.description,
          tags: rendered.tags,
          metadata: { materials: ["PLA"] },
          sectionId: "77",
        }),
        section: { name: "Keychains", id: "77" },
      });

      expect(plan.listingChanges).toEqual([]);
      expect(plan.listingUpdate).toBeNull();
    });

    test("moves the listing into the template's section", () => {
      const plan = push({
        listing: listing({ sectionId: "12" }),
        section: { name: "Keychains", id: "77" },
        sectionNames: new Map([["12", "Misc"]]),
      });

      expect(plan.listingUpdate?.sectionId).toBe("77");
      expect(plan.listingChanges).toContainEqual({ field: "section", from: "Misc", to: "Keychains" });
    });

    test("warns about a section it cannot set and still pushes the other fields", () => {
      const plan = push({
        section: { name: "Keychains", id: null, unresolved: 'section "Keychains" does not exist on Etsy yet (needs shops_w to create)' },
      });

      expect(plan.listingUpdate?.sectionId).toBeUndefined();
      expect(plan.listingUpdate?.description).toBeDefined();
      expect(plan.warnings).toEqual(['section "Keychains" does not exist on Etsy yet (needs shops_w to create)']);
    });

    test("leaves the section alone when the section field is not synced", () => {
      const plan = push({
        isSynced: (field) => field !== "section",
        section: { name: "Keychains", id: "77" },
      });

      expect(plan.listingUpdate?.sectionId).toBeUndefined();
    });

    test("throws when the template cannot be rendered", () => {
      expect(() => push({ product: productRow({ templateFields: {} }) })).toThrow(ListingTemplateError);
    });

    test("an untemplated product still pushes its own description and the link's tags and materials", () => {
      const plan = push({ product: productRow({ listingTemplateId: null }), template: null });

      expect(plan.listingUpdate).toMatchObject({
        description: "Roar into the season.",
        tags: ["link tag"],
        materials: ["Link material"],
      });
      expect(plan.listingUpdate?.sectionId).toBeUndefined();
    });
  });

  describe("draft", () => {
    test("takes the package weight and size from defaults, never from other listings", () => {
      const { draft, inherited } = buildDraft({
        product: productRow(),
        variants: [],
        listingDefaults: {},
        linkMetadata: [{ itemWeight: 10, itemLength: 10 }, { itemWeight: 10, itemLength: 10 }],
        provider: "etsy",
        template: templateRow({
          channelDefaults: {
            etsy: { itemWeight: 2, itemWeightUnit: "oz", itemLength: 6, itemWidth: 4, itemHeight: 1, itemDimensionsUnit: "in" },
          },
        }),
        maxTags: 13,
      });

      expect(draft.metadata).toMatchObject({
        itemWeight: 2,
        itemWeightUnit: "oz",
        itemLength: 6,
        itemWidth: 4,
        itemHeight: 1,
        itemDimensionsUnit: "in",
      });
      expect(inherited).not.toContain("itemWeight");

      const untemplated = buildDraft({
        product: productRow({ listingTemplateId: null }),
        variants: [],
        linkMetadata: [{ itemWeight: 10 }],
        provider: "etsy",
        template: null,
      });
      expect(untemplated.draft.metadata).not.toHaveProperty("itemWeight");
    });

    test("uses the rendered copy and the template's channel defaults over the connection's", () => {
      const { draft, inherited, section, warnings } = buildDraft({
        product: productRow(),
        variants: [],
        listingDefaults: { taxonomyId: 1, whoMade: "i_did", whenMade: "2020_2026" },
        linkMetadata: [{ readinessStateId: 5, materials: ["Resin"] }],
        provider: "etsy",
        template: templateRow(),
        maxTags: 13,
      });

      expect(draft.description).toBe("Roar into the season.\n\nA Leo keychain for Leo Keychain fans.");
      expect(draft.tags).toEqual(["leo", "lion gift", "Leo keychain", "zodiac gift"]);
      expect(draft.metadata).toMatchObject({
        taxonomyId: 1027,
        shippingProfileId: 195041399355,
        whoMade: "i_did",
        readinessStateId: 5,
        materials: ["PLA"],
      });
      expect(inherited).toEqual(["readinessStateId"]);
      expect(section).toBe("Keychains");
      expect(warnings).toEqual([]);
    });

    test("an untemplated product drafts as before", () => {
      const { draft, section } = buildDraft({
        product: productRow({ listingTemplateId: null }),
        variants: [],
        listingDefaults: { taxonomyId: 1 },
        linkMetadata: [],
        provider: "etsy",
        template: null,
      });

      expect(draft.description).toBe("Roar into the season.");
      expect(draft.tags).toEqual([]);
      expect(draft.metadata.taxonomyId).toBe(1);
      expect(section).toBeNull();
    });
  });

  describe("reconcile", () => {
    test("keeps a templated product's own description instead of the channel's rendered copy", () => {
      const product = productRow({ description: "Roar into the season.", imageUrl: null });
      const plan = planReconcile({
        organizationId: ORG,
        provider: "etsy",
        listing: listing({ description: "Roar into the season.\n\nA Leo keychain for Leo Keychain fans." }),
        inventory,
        existing: {
          product,
          template: templateRow(),
          link: {
            id: "link-1",
            productId: product.id,
            provider: "etsy",
            externalId: "111",
            metadata: {},
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: "2026-12-01T00:00:00Z",
          },
          variants: [],
        },
        skuOwners: new Map(),
      });

      expect(plan.productChanges.map((c) => c.field)).not.toContain("description");
      expect(plan.product.description).toBeUndefined();
    });
  });

  describe("shop sections", () => {
    const sectionProvider = (sections: ChannelSection[]) => {
      const created: string[] = [];
      const provider = {
        name: "etsy",
        sectionCreateScope: "shops_w",
        listSections: async () => sections,
        createSection: async (_auth: unknown, name: string) => {
          created.push(name);
          return { id: "900", name };
        },
      } as unknown as ChannelProvider;
      return { provider, created };
    };
    const connection = (scopes: string[]) => ({ credentials: {}, externalShopId: "1", scopes });

    test("resolves an existing section by name, ignoring case", async () => {
      const { provider } = sectionProvider([{ id: "77", name: "Keychains" }]);
      const resolver = createSectionResolver({ provider, connection: connection([]), create: false });

      expect(await resolver.resolve("keychains")).toEqual({ name: "keychains", id: "77" });
      expect(resolver.names().get("77")).toBe("Keychains");
    });

    test("never creates a section on a dry run", async () => {
      const { provider, created } = sectionProvider([]);
      const resolver = createSectionResolver({ provider, connection: connection(["shops_w"]), create: false });

      const section = await resolver.resolve("Wall Art");
      expect(section.id).toBeNull();
      expect(section.unresolved).toContain("an applied sync creates it");
      expect(created).toEqual([]);
    });

    test("reports the missing scope instead of creating", async () => {
      const { provider, created } = sectionProvider([]);
      const resolver = createSectionResolver({ provider, connection: connection(["shops_r"]), create: true });

      expect((await resolver.resolve("Wall Art")).unresolved).toBe(
        'section "Wall Art" does not exist on Etsy yet (needs shops_w to create)',
      );
      expect(created).toEqual([]);
    });

    test("creates a missing section once on apply when the scope is granted", async () => {
      const { provider, created } = sectionProvider([]);
      const resolver = createSectionResolver({ provider, connection: connection(["shops_w"]), create: true });

      expect(await resolver.resolve("Wall Art")).toEqual({ name: "Wall Art", id: "900" });
      expect(await resolver.resolve("wall art")).toEqual({ name: "wall art", id: "900" });
      expect(created).toEqual(["Wall Art"]);
    });
  });

  describe("Etsy shop sections", () => {
    const API = "https://openapi.etsy.com/v3/application";
    const auth = { credentials: { accessToken: "access-token" }, externalShopId: "40908492" };
    const previousKey = process.env.ETSY_API_KEY;

    beforeEach(() => {
      process.env.ETSY_API_KEY = "testkeystring:testsecret";
    });

    afterEach(() => {
      mswServer.resetHandlers();
      process.env.ETSY_API_KEY = previousKey;
    });

    test("lists and creates sections, and moves a listing into one", async () => {
      const bodies: Array<{ path: string; body: unknown }> = [];
      mswServer.use(
        http.get(`${API}/shops/:shop/sections`, () =>
          HttpResponse.json({ count: 1, results: [{ shop_section_id: 77, title: "Keychains" }] }),
        ),
        http.post(`${API}/shops/:shop/sections`, async ({ request }) => {
          bodies.push({ path: new URL(request.url).pathname, body: await request.json() });
          return HttpResponse.json({ shop_section_id: 78, title: "Wall Art" });
        }),
        http.patch(`${API}/shops/:shop/listings/:id`, async ({ request }) => {
          bodies.push({ path: new URL(request.url).pathname, body: await request.json() });
          return HttpResponse.json({});
        }),
      );

      expect(await etsyProvider.listSections!(auth)).toEqual([{ id: "77", name: "Keychains" }]);
      expect(await etsyProvider.createSection!(auth, "Wall Art")).toEqual({ id: "78", name: "Wall Art" });
      await etsyProvider.updateListing(auth, { externalId: "111", sectionId: "78" });

      expect(bodies).toEqual([
        { path: "/v3/application/shops/40908492/sections", body: { title: "Wall Art" } },
        { path: "/v3/application/shops/40908492/listings/111", body: { shop_section_id: 78 } },
      ]);
      expect(etsyProvider.maxTags).toBe(13);
      expect(etsyProvider.sectionCreateScope).toBe("shops_w");
    });
  });
});
