import { EnvelopArmor } from "@escape.tech/graphql-armor";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * GraphQL Armor security plugin.
 * @see https://github.com/escape-technologies/graphql-armor
 */
const armor = new EnvelopArmor({
  blockFieldSuggestion: {
    enabled: isProdEnv,
  },
  maxDepth: {
    enabled: true,
    n: 10,
    // Measure depth through fragment spreads to the fields they select.
    // Unflattened, every spread counts as one extra nesting level, so a query
    // written with fragments (the codegen norm) reads deeper than the identical
    // query inlined, which protects nothing since inlining sidesteps it
    flattenFragments: true,
  },
  costLimit: {
    enabled: true,
    maxCost: Number(GRAPHQL_MAX_COMPLEXITY_COST),
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
    // Price a fragment spread as the fields it selects, at the depth they sit.
    // Unflattened, every spread counts as one extra nesting level, so a
    // selection written with fragments costs 1.5x per spread more than the
    // identical selection inlined, a surcharge that protects nothing since
    // inlining sidesteps it
    flattenFragments: true,
    ignoreIntrospection: true,
  },
});

const { plugins: armorPlugin } = armor.protect();

export default armorPlugin;
