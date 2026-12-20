import { beforeEach, describe, expect, test } from "bun:test";
import { useGrafast } from "grafast/envelop";
import { createYoga } from "graphql-yoga";
import { createWithPgClient } from "postgraphile/adaptors/pg";

import { createApiKey, revokeApiKey } from "lib/apiKeys";
import authenticationPlugin from "lib/graphql/plugins/authentication.plugin";
import { setModule } from "lib/modules";
import { setupTestContext } from "test/setup/testContext";

/**
 * A partner's product feed: the brand picks products by rule, and the
 * partner's site reads them with a site key that reaches the feed and
 * nothing else. Every name and address is a placeholder
 */

const ORG = "org-partner-feed";
const OTHER_ORG = "org-partner-feed-other";
const PEPPER = process.env.API_KEY_PEPPER ?? "";
const owner = { id: "user-feed-owner", name: "Owner" };
const member = { id: "user-feed-member", name: "Member" };

type Body<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
};

type Item = {
  name: string;
  imageUrl: string | null;
  price: string | null;
  fromPrice: boolean;
  currency: string;
  etsyUrl: string;
  category: string | null;
  collections: string[];
};

type Feed = { live: boolean; offReason: string | null; items: Item[] };

const FEED = /* GraphQL */ `
  query ($partnerId: UUID) {
    partnerFeed(partnerId: $partnerId) {
      live
      offReason
      items { name imageUrl price fromPrice currency etsyUrl category collections }
    }
  }
`;

const SITE_KEY = /* GraphQL */ `
  mutation ($input: CreatePartnerSiteKeyInput!) {
    createPartnerSiteKey(input: $input) { rowId name prefix scopes secret }
  }
`;

const ADD_PICK = /* GraphQL */ `
  mutation ($pick: PartnerProductPickInput!) {
    createPartnerProductPick(input: { partnerProductPick: $pick }) {
      partnerProductPick { rowId kind value productId }
    }
  }
`;

describe("partner product feed", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** The server's GraphQL pipeline: the authentication plugin, then Grafast */
  const send = async <T>(
    key: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Body<T>> => {
    const { pool, db } = globalThis.__TEST_DATABASE__;
    const yoga = createYoga({
      schema: globalThis.__TEST_SCHEMA__,
      plugins: [authenticationPlugin, useGrafast()],
      context: async ({ request }) => ({
        request,
        db,
        withPgClient: createWithPgClient({ pool }),
        pgSubscriber: null,
      }),
    });
    const res = await yoga.fetch("http://localhost:4001/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    return (await res.json()) as Body<T>;
  };

  let programId: string;
  let partnerId: string;

  const seedPartner = async (org: string, first: string, code: string) => {
    const program = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Partners') returning id",
      [org],
    );
    const person = await one(
      "insert into person (organization_id, first_name, last_name) values ($1, $2, 'Example') returning id",
      [org, first],
    );
    const partner = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, current_date - 10) returning id",
      [org, program, person],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, $3)",
      [org, partner, code],
    );

    return { program, partner };
  };

  /** A product listed on Etsy, with its listing link and any variants */
  const seedProduct = async (
    org: string,
    fields: {
      name: string;
      sku: string;
      price?: string;
      category1?: string | null;
      category2?: string | null;
      collections?: string[];
      isActive?: boolean;
      isRestricted?: boolean;
      imageUrl?: string | null;
      listing?: Record<string, unknown> | null;
      variantPrices?: Array<string | null>;
    },
  ) => {
    const product = await one(
      `insert into product (organization_id, name, sku, unit_price, retail_price, cost_price,
                            category1, category2, collections, is_active, is_restricted, image_url)
       values ($1, $2, $3, $4, $4, 3.10, $5, $6, $7, $8, $9, $10) returning id`,
      [
        org,
        fields.name,
        fields.sku,
        fields.price ?? "20.00",
        fields.category1 ?? null,
        fields.category2 ?? null,
        fields.collections ?? [],
        fields.isActive ?? true,
        fields.isRestricted ?? false,
        fields.imageUrl === undefined
          ? `https://i.etsystatic.test/${fields.sku}.jpg`
          : fields.imageUrl,
      ],
    );
    if (fields.listing !== null) {
      await ctx.pool.query(
        `insert into product_external_link (product_id, provider, external_id, metadata)
         values ($1, 'etsy', $2, $3)`,
        [
          product,
          `listing-${fields.sku}`,
          JSON.stringify({
            state: "active",
            currency: "USD",
            url: `https://www.etsy.com/listing/${fields.sku}/a-title?utm_source=mantle&utm_medium=api`,
            ...fields.listing,
          }),
        ],
      );
    }
    for (const [index, price] of (fields.variantPrices ?? []).entries()) {
      await ctx.pool.query(
        "insert into product_variant (organization_id, product_id, sku, options, price) values ($1, $2, $3, $4, $5)",
        [
          org,
          product,
          `${fields.sku}-${index}`,
          JSON.stringify({ size: String(index) }),
          price,
        ],
      );
    }

    return product;
  };

  const pick = (
    kind: "collection" | "category" | "product",
    value: string,
    partner = partnerId,
    org = ORG,
  ) =>
    ctx.pool.query(
      kind === "product"
        ? "insert into partner_product_pick (organization_id, partner_id, kind, product_id) values ($1, $2, $3, $4)"
        : "insert into partner_product_pick (organization_id, partner_id, kind, value) values ($1, $2, $3, $4)",
      [org, partner, kind, value],
    );

  const siteKey = async (partner = partnerId, org = ORG) =>
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    createApiKey(ctx.db as any, PEPPER, {
      organizationId: org,
      name: "Site key",
      scopes: ["partners:feed"],
      partnerId: partner,
    });

  const readAsSite = async (secret: string) => {
    const body = await send<{ partnerFeed: Feed }>(secret, FEED);
    expect(body.errors).toBeUndefined();
    return body.data!.partnerFeed;
  };

  beforeEach(async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await setModule(ctx.db, OTHER_ORG, "partners", true);
    ({ program: programId, partner: partnerId } = await seedPartner(
      ORG,
      "Audrey",
      "AUDREY",
    ));
  });

  describe("rules", () => {
    test("collection, category and product picks resolve to live products with public fields only", async () => {
      await seedProduct(ORG, {
        name: "Aries Keychain",
        sku: "3DP-KEY-ZOD-ARI",
        collections: ["Zodiac"],
        category1: "Keychains",
        variantPrices: ["12.00", "15.50", null],
        price: "14.00",
      });
      await seedProduct(ORG, {
        name: "Orion Constellation",
        sku: "3DP-WALL-CONST-ORI",
        collections: [" zodiac ", "Wall"],
        category1: "Wall art",
        imageUrl: null,
        listing: { imageUrls: ["https://i.etsystatic.test/orion-listing.jpg"] },
      });
      await seedProduct(ORG, {
        name: "Pen Cup",
        sku: "3DP-DESK-PEN",
        category1: "Desk decor",
      });
      await seedProduct(ORG, {
        name: "Cable Tidy",
        sku: "3DP-DESK-CABLE",
        category1: "Organizers",
        category2: "desk DECOR",
      });
      const single = await seedProduct(ORG, {
        name: "Lamp",
        sku: "3DP-LAMP",
        category1: "Lighting",
      });
      await seedProduct(ORG, { name: "Unpicked", sku: "3DP-OTHER" });
      await pick("collection", "Zodiac");
      await pick("category", "Desk decor");
      await pick("product", single);

      const feed = await readAsSite((await siteKey()).secret);

      expect(feed.live).toBe(true);
      expect(feed.offReason).toBeNull();
      expect(feed.items.map((item) => item.name)).toEqual([
        "Aries Keychain",
        "Cable Tidy",
        "Lamp",
        "Orion Constellation",
        "Pen Cup",
      ]);

      const aries = feed.items[0]!;
      expect(aries).toEqual({
        name: "Aries Keychain",
        imageUrl: "https://i.etsystatic.test/3DP-KEY-ZOD-ARI.jpg",
        price: "12.00",
        fromPrice: true,
        currency: "USD",
        etsyUrl:
          "https://www.etsy.com/listing/3DP-KEY-ZOD-ARI/a-title?coupon=AUDREY",
        category: "Keychains",
        collections: ["Zodiac"],
      });
      const orion = feed.items[3]!;
      expect(orion.imageUrl).toBe("https://i.etsystatic.test/orion-listing.jpg");
      expect(orion.collections).toEqual(["Zodiac"]);
      expect(orion.price).toBe("20.00");
      expect(orion.fromPrice).toBe(false);
      expect(feed.items[1]!.collections).toEqual([]);
    });

    test("inactive, restricted, unlisted and other workspaces' products are dropped", async () => {
      await seedProduct(ORG, { name: "Live", sku: "Z-LIVE", collections: ["Zodiac"] });
      await seedProduct(ORG, {
        name: "Inactive",
        sku: "Z-OFF",
        collections: ["Zodiac"],
        isActive: false,
      });
      await seedProduct(ORG, {
        name: "Restricted",
        sku: "Z-RESTRICTED",
        collections: ["Zodiac"],
        isRestricted: true,
      });
      await seedProduct(ORG, {
        name: "Not on Etsy",
        sku: "Z-NOLINK",
        collections: ["Zodiac"],
        listing: null,
      });
      await seedProduct(ORG, {
        name: "Etsy draft",
        sku: "Z-DRAFT",
        collections: ["Zodiac"],
        listing: { state: "draft" },
      });
      await seedProduct(OTHER_ORG, {
        name: "Elsewhere",
        sku: "Z-ELSEWHERE",
        collections: ["Zodiac"],
      });
      await pick("collection", "zodiac");

      const feed = await readAsSite((await siteKey()).secret);

      expect(feed.items.map((item) => item.name)).toEqual(["Live"]);
    });

    test("a listing link that is not Etsy's falls back to the listing id", async () => {
      await seedProduct(ORG, {
        name: "Odd link",
        sku: "ODD",
        collections: ["Zodiac"],
        listing: { url: "javascript:alert(1)" },
      });
      await pick("collection", "Zodiac");

      const [item] = (await readAsSite((await siteKey()).secret)).items;

      expect(item!.etsyUrl).toBe(
        "https://www.etsy.com/listing/listing-ODD?coupon=AUDREY",
      );
    });
  });

  describe("when the feed is off", () => {
    beforeEach(async () => {
      await seedProduct(ORG, { name: "Aries", sku: "Z-ARI", collections: ["Zodiac"] });
      await pick("collection", "Zodiac");
    });

    const cases: Array<[string, () => Promise<unknown>, string]> = [
      [
        "the partnership ended",
        () =>
          ctx.pool.query(
            "update partner set ended_on = current_date - 1 where id = $1",
            [partnerId],
          ),
        "The partnership has ended",
      ],
      [
        "the partner is paused",
        () =>
          ctx.pool.query(
            "update partner set status = 'paused', paused_on = current_date, pause_reason = 'Review' where id = $1",
            [partnerId],
          ),
        "The partner is paused",
      ],
      [
        "their code is switched off",
        () =>
          ctx.pool.query(
            "update referral_code set active = false where partner_id = $1",
            [partnerId],
          ),
        "The partner has no live Etsy code",
      ],
      [
        "their coupon is not live in Etsy yet",
        () =>
          ctx.pool.query(
            "update referral_code set etsy_coupon_pending = true where partner_id = $1",
            [partnerId],
          ),
        "The partner has no live Etsy code",
      ],
      [
        "the program is paused",
        () =>
          ctx.pool.query(
            "update partner_program set status = 'paused' where id = $1",
            [programId],
          ),
        "The program is paused",
      ],
      [
        "Partners is turned off",
        () => setModule(ctx.db, ORG, "partners", false),
        "Partners is turned off for this workspace",
      ],
    ];

    for (const [label, turnOff, reason] of cases) {
      test(`the site reads it empty when ${label}; the preview says why`, async () => {
        const { secret } = await siteKey();
        expect((await readAsSite(secret)).items).toHaveLength(1);

        await turnOff();

        expect(await readAsSite(secret)).toEqual({
          live: false,
          offReason: null,
          items: [],
        });

        const preview = await asMember().execute<{ partnerFeed: Feed }>(FEED, {
          partnerId,
        });
        expect(preview.errors).toBeUndefined();
        expect(preview.data!.partnerFeed.live).toBe(false);
        expect(preview.data!.partnerFeed.offReason).toBe(reason);
        expect(preview.data!.partnerFeed.items).toHaveLength(1);
      });
    }
  });

  describe("site keys", () => {
    test("an owner creates a site key tied to the partner, shown once", async () => {
      const result = await asOwner().execute<{
        createPartnerSiteKey: { name: string; scopes: string[]; secret: string };
      }>(SITE_KEY, { input: { partnerId } });

      expect(result.errors).toBeUndefined();
      const key = result.data!.createPartnerSiteKey;
      expect(key.name).toBe("Site key for Audrey Example");
      expect(key.scopes).toEqual(["partners:feed"]);
      const stored = (
        await ctx.pool.query("select partner_id from api_key where prefix = $1", [
          key.secret.slice(0, 9),
        ])
      ).rows[0];
      expect(stored.partner_id).toBe(partnerId);
    });

    test("a member cannot create one, and an outsider learns nothing", async () => {
      const byMember = await asMember().execute(SITE_KEY, {
        input: { partnerId },
      });
      expect(byMember.errors?.[0]?.message).toContain("owners and admins");

      const byOutsider = await ctx
        .graphqlAs(owner, [OTHER_ORG])
        .execute(SITE_KEY, { input: { partnerId } });
      expect(byOutsider.errors?.[0]?.message).toBe(
        "Not authorized for this workspace",
      );
    });

    test("a removed partner gets no site key", async () => {
      await ctx.pool.query(
        "update partner set status = 'removed', ended_on = current_date where id = $1",
        [partnerId],
      );

      const result = await asOwner().execute(SITE_KEY, { input: { partnerId } });

      expect(result.errors?.[0]?.extensions?.code).toBe("PARTNER_REMOVED");
    });

    test("a workspace key cannot be given the feed scope by name", async () => {
      const result = await asOwner().execute(
        /* GraphQL */ `
          mutation ($input: CreateApiKeyInput!) {
            createApiKey(input: $input) { rowId }
          }
        `,
        {
          input: { organizationId: ORG, name: "Sneaky", scopes: ["partners:feed"] },
        },
      );
      expect(result.errors?.[0]?.message).toContain(
        "Choose from the available scopes",
      );

      await expect(
        ctx.pool.query(
          "insert into api_key (organization_id, name, prefix, key_hash, scopes) values ($1, 'x', 'mk_x', 'h', '{partners:feed}')",
          [ORG],
        ),
      ).rejects.toThrow();
      await expect(
        ctx.pool.query(
          "insert into api_key (organization_id, name, prefix, key_hash, scopes, partner_id) values ($1, 'x', 'mk_x', 'h', '{partners:feed,partners:read}', $2)",
          [ORG, partnerId],
        ),
      ).rejects.toThrow();
    });

    test("a site key reads nothing but its own partner's feed, introspection included", async () => {
      const other = await seedPartner(ORG, "Blake", "BLAKE");
      const { secret } = await siteKey();

      const forOther = await send(secret, FEED, { partnerId: other.partner });
      expect(forOther.errors?.[0]?.extensions?.code).toBe("NOT_FOUND");

      const ownById = await send<{ partnerFeed: Feed }>(secret, FEED, {
        partnerId,
      });
      expect(ownById.errors).toBeUndefined();
      expect(ownById.data!.partnerFeed.live).toBe(true);

      for (const query of [
        "{ products { nodes { name costPrice } } }",
        "{ partners { nodes { rowId notes } } }",
        "{ referralCodes { nodes { code } } }",
        "{ apiKeys { nodes { name } } }",
        "{ __schema { types { name } } }",
        `mutation { createPartnerSiteKey(input: { partnerId: "${partnerId}" }) { secret } }`,
      ]) {
        const body = await send(secret, query);
        expect(body.data ?? null).toBeNull();
        expect(body.errors?.[0]?.extensions?.code).toBe("FORBIDDEN");
      }
    });

    test("a revoked key reads nothing", async () => {
      const { rowId, secret } = await siteKey();
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      await revokeApiKey(ctx.db as any, rowId);

      const body = await send(secret, FEED);

      expect(body.data ?? null).toBeNull();
      expect(body.errors?.[0]?.extensions?.code).toBe("UNAUTHENTICATED");
    });
  });

  describe("picks", () => {
    test("a member adds and removes picks; a duplicate or another workspace's product is refused", async () => {
      const added = await asMember().execute<{
        createPartnerProductPick: { partnerProductPick: { rowId: string } };
      }>(ADD_PICK, {
        pick: { organizationId: ORG, partnerId, kind: "collection", value: "Zodiac" },
      });
      expect(added.errors).toBeUndefined();

      const duplicate = await asMember().execute(ADD_PICK, {
        pick: { organizationId: ORG, partnerId, kind: "collection", value: "zodiac" },
      });
      expect(duplicate.errors).toBeDefined();

      const elsewhere = await seedProduct(OTHER_ORG, { name: "Theirs", sku: "THEIRS" });
      const crossed = await asMember().execute(ADD_PICK, {
        pick: { organizationId: ORG, partnerId, kind: "product", productId: elsewhere },
      });
      expect(crossed.errors).toBeDefined();

      const removed = await asMember().execute(
        /* GraphQL */ `
          mutation ($rowId: UUID!) {
            deletePartnerProductPick(input: { rowId: $rowId }) { deletedPartnerProductPickId }
          }
        `,
        { rowId: added.data!.createPartnerProductPick.partnerProductPick.rowId },
      );
      expect(removed.errors).toBeUndefined();
      const left = await ctx.pool.query(
        "select count(*)::int as n from partner_product_pick where partner_id = $1",
        [partnerId],
      );
      expect(left.rows[0].n).toBe(0);
    });

    test("a pick must name a collection or category, or a product, not both", async () => {
      const product = await seedProduct(ORG, { name: "P", sku: "P" });
      for (const [kind, value, productId] of [
        ["collection", null, null],
        ["collection", "  ", null],
        ["category", "Desk decor", product],
        ["product", null, null],
        ["product", "Lamp", product],
        ["tag", "zodiac", null],
      ] as const) {
        await expect(
          ctx.pool.query(
            "insert into partner_product_pick (organization_id, partner_id, kind, value, product_id) values ($1, $2, $3, $4, $5)",
            [ORG, partnerId, kind, value, productId],
          ),
        ).rejects.toThrow();
      }
    });
  });
});
