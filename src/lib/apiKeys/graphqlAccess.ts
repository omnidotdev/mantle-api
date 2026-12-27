import {
  GraphQLError,
  TypeInfo,
  getNamedType,
  isInputObjectType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  typeFromAST,
  visit,
  visitWithTypeInfo,
} from "graphql";

import type {
  DocumentNode,
  GraphQLInputType,
  GraphQLSchema,
  GraphQLType,
} from "graphql";

/**
 * What a workspace API key may reach in GraphQL. A key acts in its own
 * workspace only (the SQL workspace scope still applies), and every field of
 * an operation it sends must be granted by one of its scopes: a root field the
 * scope lists, or any field of a type the scope lists whose result is a scalar
 * or another granted type. Everything else, introspection included, is
 * refused before the operation runs
 */

/**
 * Read the workspace's catalog: products, variants (SKUs, print file ids),
 * listing templates and sales channel listing links
 */
export const CATALOG_READ_SCOPE = "catalog:read";

/** Read the workspace's sales channel connections (provider and status) */
export const CHANNELS_READ_SCOPE = "channels:read";

/** Read the workspace's channel orders and lines, shipping addresses included */
export const ORDERS_READ_SCOPE = "orders:read";

/** Mark orders shipped, and create or cancel hand-entered orders */
export const ORDERS_WRITE_SCOPE = "orders:write";

/** Read partner programs, partners, codes, statements and import alerts */
export const PARTNERS_READ_SCOPE = "partners:read";

/**
 * Submit partner applications, and nothing else: for a brand's site to post
 * its "Become a partner" form. It cannot read applications back
 */
export const PARTNERS_APPLY_SCOPE = "partners:apply";

/**
 * Read one partner's product feed (`partnerFeed`), and nothing else: for a
 * partner's own site to show the brand's products it features. A key with it
 * is tied to that partner (a site key) and cannot hold another scope
 */
export const PARTNERS_FEED_SCOPE = "partners:feed";

interface ScopeAccess {
  query?: readonly string[];
  mutation?: readonly string[];
  /** Object types whose fields the scope reads */
  types: readonly string[];
}

/** A table's type with its connection and edge types */
const withConnection = (type: string): string[] => [
  type,
  `${type}Connection`,
  `${type}Edge`,
];

/** Each GraphQL scope's surface; a scope missing here reaches nothing */
export const GRAPHQL_SCOPE_ACCESS: Readonly<Record<string, ScopeAccess>> = {
  [CATALOG_READ_SCOPE]: {
    query: [
      "products",
      "product",
      "productVariants",
      "productVariant",
      "listingTemplates",
      "listingTemplate",
      "productExternalLinks",
      "productExternalLink",
    ],
    types: [
      ...withConnection("Product"),
      ...withConnection("ProductVariant"),
      ...withConnection("ListingTemplate"),
      ...withConnection("ProductExternalLink"),
    ],
  },
  [CHANNELS_READ_SCOPE]: {
    query: ["channelConnections", "channelConnection"],
    types: withConnection("ChannelConnection"),
  },
  [ORDERS_READ_SCOPE]: {
    query: ["channelOrders", "channelOrder"],
    types: [
      ...withConnection("ChannelOrder"),
      ...withConnection("ChannelOrderLine"),
    ],
  },
  [ORDERS_WRITE_SCOPE]: {
    mutation: ["markOrderShipped", "createManualOrder", "cancelManualOrder"],
    types: [
      "MarkOrderShippedPayload",
      "CreateManualOrderPayload",
      "CancelManualOrderPayload",
    ],
  },
  [PARTNERS_READ_SCOPE]: {
    query: [
      "partnerPrograms",
      "partnerProgram",
      "partners",
      "partner",
      "referralCodes",
      "referralCode",
      "partnerStatements",
      "partnerImportStatus",
      "partnerCodeAlerts",
    ],
    types: [
      ...withConnection("PartnerProgram"),
      ...withConnection("Partner"),
      ...withConnection("ReferralCode"),
      "PartnerStatement",
      "PartnerImportStatus",
      "PartnerCodeAlerts",
      "PartnerCouponToCreate",
      "PartnerCouponToTurnOff",
      "PartnerCodeLateUse",
    ],
  },
  [PARTNERS_APPLY_SCOPE]: {
    mutation: ["submitPartnerApplication"],
    types: ["SubmitPartnerApplicationPayload"],
  },
  [PARTNERS_FEED_SCOPE]: {
    query: ["partnerFeed"],
    types: ["PartnerFeed", "PartnerFeedItem"],
  },
};

/** Types every scope reads (pagination) */
const SHARED_TYPES: readonly string[] = ["PageInfo"];

interface Grant {
  query: Set<string>;
  mutation: Set<string>;
  types: Set<string>;
}

const grantOf = (scopes: readonly string[]): Grant => {
  const grant: Grant = {
    query: new Set(),
    mutation: new Set(),
    types: new Set(SHARED_TYPES),
  };
  for (const scope of scopes) {
    const access = GRAPHQL_SCOPE_ACCESS[scope];
    if (!access) continue;
    for (const field of access.query ?? []) grant.query.add(field);
    for (const field of access.mutation ?? []) grant.mutation.add(field);
    for (const type of access.types) grant.types.add(type);
  }

  return grant;
};

/**
 * The object type a connection filter input filters on, e.g. `PersonFilter`
 * -> Person, `PartnerToManyPayoutFilter` -> Payout. Filtering on a relation
 * reveals the related rows as surely as reading them, so it needs the same
 * grant
 */
const filteredType = (
  schema: GraphQLSchema,
  inputTypeName: string,
): string | null => {
  const match =
    /^\w+?ToMany(\w+)Filter$/.exec(inputTypeName) ??
    /^(\w+)Filter$/.exec(inputTypeName);
  const name = match?.[1];

  return name && isObjectType(schema.getType(name)) ? name : null;
};

/**
 * Every schema coordinate in `document` (and in the input objects its
 * variables carry) that `scopes` do not grant. Empty means the operation may
 * run
 */
export const refusedCoordinates = (
  schema: GraphQLSchema,
  document: DocumentNode,
  scopes: readonly string[],
  variables: Record<string, unknown> | null | undefined = {},
): string[] => {
  const grant = grantOf(scopes);
  const refused = new Set<string>();

  const checkInputType = (type: GraphQLType | null | undefined) => {
    const named = type ? getNamedType(type) : null;
    if (!named || !isInputObjectType(named)) return;
    const target = filteredType(schema, named.name);
    if (target && !grant.types.has(target)) refused.add(named.name);
  };

  /** Walk a variable's value through its declared input type */
  const checkInputValue = (type: GraphQLInputType, value: unknown): void => {
    if (value === null || value === undefined) return;
    if (isNonNullType(type)) {
      checkInputValue(type.ofType, value);
      return;
    }
    if (isListType(type)) {
      for (const item of Array.isArray(value) ? value : [value])
        checkInputValue(type.ofType, item);
      return;
    }
    if (!isInputObjectType(type) || typeof value !== "object") return;

    checkInputType(type);
    const fields = type.getFields();
    for (const [key, item] of Object.entries(value)) {
      const field = fields[key];
      if (field) checkInputValue(field.type, item);
    }
  };

  const typeInfo = new TypeInfo(schema);
  visit(
    document,
    visitWithTypeInfo(typeInfo, {
      Field(node) {
        const name = node.name.value;
        if (name === "__typename") return;

        const parent = typeInfo.getParentType();
        const field = typeInfo.getFieldDef();
        const coordinate = `${parent?.name ?? "?"}.${name}`;
        if (!parent || !field) {
          refused.add(coordinate);
          return;
        }

        const granted =
          parent === schema.getQueryType()
            ? grant.query.has(name)
            : parent === schema.getMutationType()
              ? grant.mutation.has(name)
              : parent !== schema.getSubscriptionType() &&
                grant.types.has(parent.name);
        const result = getNamedType(field.type);
        if (!granted || !(isLeafType(result) || grant.types.has(result.name)))
          refused.add(coordinate);
      },
      Argument() {
        checkInputType(typeInfo.getInputType());
      },
      ObjectField() {
        checkInputType(typeInfo.getInputType());
      },
      VariableDefinition(node) {
        const type = typeFromAST(schema, node.type) as
          | GraphQLInputType
          | undefined;
        if (!type) return;
        checkInputType(type);
        checkInputValue(type, variables?.[node.variable.name.value]);
      },
    }),
  );

  return [...refused].sort();
};

/** The error a key gets for an operation outside its scopes */
export const scopeRefusal = (coordinates: string[]): GraphQLError =>
  new GraphQLError(
    `This API key's scopes do not allow ${coordinates.join(", ")}`,
    { extensions: { code: "FORBIDDEN" } },
  );
