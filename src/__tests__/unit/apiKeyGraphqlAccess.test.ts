import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildSchema, getNamedType, isObjectType, parse } from "graphql";

import { API_KEY_SCOPES } from "lib/apiKeys";
import {
  GRAPHQL_SCOPE_ACCESS,
  refusedCoordinates,
} from "lib/apiKeys/graphqlAccess";

const schema = buildSchema(
  readFileSync(
    join(import.meta.dir, "../../generated/graphql/schema.graphql"),
    "utf8",
  ),
);

describe("API key GraphQL scopes", () => {
  test("every granted root field and type exists in the schema", () => {
    const query = schema.getQueryType()!.getFields();
    const mutation = schema.getMutationType()!.getFields();

    for (const [scope, access] of Object.entries(GRAPHQL_SCOPE_ACCESS)) {
      expect(API_KEY_SCOPES).toContain(scope);
      for (const field of access.query ?? []) expect(query[field]).toBeDefined();
      for (const field of access.mutation ?? [])
        expect(mutation[field]).toBeDefined();
      for (const type of access.types)
        expect(isObjectType(schema.getType(type))).toBe(true);
    }
  });

  test("a granted root field returns a type its scope grants", () => {
    const query = schema.getQueryType()!.getFields();
    const mutation = schema.getMutationType()!.getFields();

    for (const access of Object.values(GRAPHQL_SCOPE_ACCESS)) {
      for (const [fields, names] of [
        [query, access.query ?? []],
        [mutation, access.mutation ?? []],
      ] as const) {
        for (const name of names) {
          const type = getNamedType(fields[name]!.type);
          expect(access.types).toContain(type.name);
        }
      }
    }
  });

  test("an operation inside the scopes passes", () => {
    const document = parse(`
      query ($org: String!) {
        productVariants(filter: { organizationId: { equalTo: $org }, sku: { isNull: false } }) {
          nodes { sku product { rowId name __typename } }
          pageInfo { hasNextPage endCursor }
        }
      }
    `);

    expect(
      refusedCoordinates(schema, document, ["catalog:read"], { org: "o" }),
    ).toEqual([]);
  });

  test("catalog:read covers a storefront's product page", () => {
    const document = parse(`
      query ($id: UUID!) {
        product(rowId: $id) {
          name
          renderedListingDescription
          listingTemplate { name }
          productExternalLinks(first: 1, condition: { provider: "etsy" }) {
            nodes { externalId metadata }
          }
          productVariants(first: 50) { nodes { options isActive } }
        }
      }
    `);

    expect(refusedCoordinates(schema, document, ["catalog:read"])).toEqual([]);
  });

  test("a relation into an ungranted type is refused, even with only __typename", () => {
    const document = parse(
      "{ products { nodes { supplier { __typename } inventoryAdjustments { totalCount } } } }",
    );

    expect(refusedCoordinates(schema, document, ["catalog:read"])).toEqual([
      "InventoryAdjustmentConnection.totalCount",
      "Product.inventoryAdjustments",
      "Product.supplier",
    ]);
  });

  test("an unknown scope grants nothing", () => {
    expect(
      refusedCoordinates(schema, parse("{ channelOrders { totalCount } }"), [
        "orders:everything",
      ]),
    ).toEqual(["ChannelOrderConnection.totalCount", "Query.channelOrders"]);
  });

  test("filters through relations need the related type", () => {
    const document = parse(
      "query ($f: ChannelOrderFilter) { channelOrders(filter: $f) { totalCount } }",
    );
    const variables = {
      f: {
        channelOrderLines: {
          some: { productVariant: { sku: { equalTo: "x" } } },
        },
      },
    };

    expect(
      refusedCoordinates(schema, document, ["orders:read"], variables),
    ).toEqual(["ProductVariantFilter"]);
    expect(
      refusedCoordinates(
        schema,
        document,
        ["orders:read", "catalog:read"],
        variables,
      ),
    ).toEqual([]);
  });

  test("partners:feed reaches the partner feed and nothing else", () => {
    expect(
      refusedCoordinates(
        schema,
        parse(`{
          partnerFeed {
            live
            items { name imageUrl price fromPrice currency etsyUrl category collections }
          }
        }`),
        ["partners:feed"],
      ),
    ).toEqual([]);

    expect(
      refusedCoordinates(
        schema,
        parse(
          "{ partners { nodes { rowId } } products { nodes { costPrice } } __schema { types { name } } }",
        ),
        ["partners:feed"],
      ),
    ).toEqual(
      expect.arrayContaining([
        "Product.costPrice",
        "Query.__schema",
        "Query.partners",
        "Query.products",
      ]),
    );
  });
});
