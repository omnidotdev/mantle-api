import { describe, expect, it } from "bun:test";

import { createSchema, createYoga } from "graphql-yoga";

import armorPlugin from "lib/graphql/plugins/armor.plugin";

const yoga = createYoga({
  schema: createSchema({
    typeDefs: /* GraphQL */ `
      type Node {
        a: String
        b: String
        c: String
        d: String
        e: String
        f: String
        g: String
        h: String
        child: Node
      }

      type Query {
        node: Node
      }
    `,
    resolvers: { Query: { node: () => null } },
  }),
  plugins: armorPlugin,
  maskedErrors: false,
});

/** Run a query and return its error messages (empty when it was accepted) */
const errorsFor = async (query: string) => {
  const response = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const body = (await response.json()) as {
    errors?: { message: string }[];
  };
  return (body.errors ?? []).map((e) => e.message);
};

const FIELDS = "a b c d e f g h";

/** `levels` nested nodes selecting 8 scalars each, one fragment per level */
const fragmentLevels = (levels: number) => {
  let query = "query Fragments { node { ...L1 } }\n";
  for (let i = 1; i < levels; i += 1)
    query += `fragment L${i} on Node { ${FIELDS} child { ...L${i + 1} } }\n`;
  return `${query}fragment L${levels} on Node { ${FIELDS} }\n`;
};

/** A chain of `spreads` fragments that each only spread the next one */
const spreadChain = (spreads: number) => {
  let query = "query Spreads { node { ...S1 } }\n";
  for (let i = 1; i < spreads; i += 1)
    query += `fragment S${i} on Node { ...S${i + 1} }\n`;
  return `${query}fragment S${spreads} on Node { a }\n`;
};

/** `fields` copies of one scalar, selected at depth 7 */
const wideQuery = (fields: number) =>
  `{ node { child { child { child { child { child { ${"a ".repeat(fields)}} } } } } } }`;

/** `children` nested `child` fields split across two fragments */
const deepFragments = (children: number) => {
  const half = Math.floor(children / 2);
  const nest = (n: number, inner: string) =>
    "child { ".repeat(n) + inner + " }".repeat(n);
  return [
    "query Deep { node { ...Upper } }",
    `fragment Upper on Node { ${nest(half, "...Lower")} }`,
    `fragment Lower on Node { ${nest(children - half, "a")} }`,
  ].join("\n");
};

describe("armor cost limit", () => {
  it("prices a selection written with fragments like the same selection inlined", async () => {
    // costs ~6400 at depth 16 when each spread counts as an extra nesting
    // level (over the 5000 ceiling and the depth limit of 10), and ~220 at
    // depth 6 flattened
    expect(await errorsFor(fragmentLevels(5))).toEqual([]);
  });

  it("still rejects a query whose real cost is over the limit", async () => {
    // 500 scalars at depth 7 cost ~5700, within the depth limit of 10
    const errors = await errorsFor(wideQuery(500));

    expect(errors.some((m) => m.includes("Query Cost limit"))).toBe(true);
  });
});

describe("armor depth limit", () => {
  it("measures depth through fragment spreads to the fields they select", async () => {
    // reads as depth 12 when each spread counts as an extra nesting level
    // (over the limit of 10), while the field sits at depth 2
    expect(await errorsFor(spreadChain(5))).toEqual([]);
  });

  it("still rejects a query whose real depth is over the limit", async () => {
    // 12 levels of real fields, over the limit of 10
    const errors = await errorsFor(deepFragments(10));

    expect(errors.some((m) => m.includes("Query depth limit"))).toBe(true);
  });
});
