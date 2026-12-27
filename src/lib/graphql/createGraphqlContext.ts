import { createWithPgClient } from "postgraphile/adaptors/pg";

import { dbPool, pgPool } from "lib/db/db";

import type { YogaInitialContext } from "graphql-yoga";
import type { OrganizationClaim } from "lib/authz";
import type { Observer } from "lib/graphql/plugins/authentication.plugin";
import type { WithPgClient } from "postgraphile/@dataplan/pg";
import type {
  NodePostgresPgClient,
  PgSubscriber,
} from "postgraphile/adaptors/pg";

const withPgClient = createWithPgClient({ pool: pgPool });

export interface GraphQLContext {
  /** API observer, injected by the authentication plugin. */
  observer: Observer | null;
  /** Network request. */
  request: Request;
  /** Database. */
  db: typeof dbPool;
  /** Postgres client, injected by Postgraphile. */
  withPgClient: WithPgClient<NodePostgresPgClient>;
  /** Postgres settings for the current request. */
  pgSettings: Record<string, string | undefined> | null;
  /** Postgres subscription client. */
  pgSubscriber: PgSubscriber | null;
  /** Organization IDs the authenticated user belongs to. */
  organizationIds: string[];
  /** The caller's workspaces with their roles, from the JWT claims. */
  organizations: OrganizationClaim[];
  /** A workspace API key's scopes; unset for people and services. */
  apiKeyScopes?: string[];
}

/**
 * Create a GraphQL context.
 * @see https://graphql.org/learn/execution/#root-fields-and-resolvers
 */
const createGraphqlContext = async ({
  request,
}: Omit<YogaInitialContext, "waitUntil">): Promise<
  Omit<
    GraphQLContext,
    | "observer"
    | "organizationIds"
    | "organizations"
    | "pgSettings"
    | "pgSubscriber"
  >
> => ({
  request,
  db: dbPool,
  withPgClient,
});

export default createGraphqlContext;
