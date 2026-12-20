import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * Workspace API keys, for machines such as Herald or a fulfillment service.
 *
 * - `createApiKey` (owners and admins): mint a key scoped to one workspace,
 *   returning its secret once; only a peppered hash is stored
 * - `revokeApiKey` (owners and admins): refuse the key from now on
 *
 * Any member lists the workspace's keys through the generated `apiKeys`
 * collection, which never exposes the hash or the secret
 */
const ApiKeysPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		input CreateApiKeyInput {
			organizationId: String!
			"""What the key is for, e.g. Herald"""
			name: String!
			"""
			One or more of people:read, catalog:read, channels:read,
			orders:read, orders:write, partners:read and partners:apply.
			Defaults to people:read. A partner's site key (partners:feed) is
			created with createPartnerSiteKey
			"""
			scopes: [String!]
		}

		type CreatedApiKey {
			rowId: UUID!
			name: String!
			"""The key's first characters, shown in lists to tell keys apart"""
			prefix: String!
			scopes: [String!]!
			createdAt: Datetime!
			"""The key itself. Shown only now: it cannot be read again"""
			secret: String!
		}

		extend type Mutation {
			createApiKey(input: CreateApiKeyInput!): CreatedApiKey!
			"""Revoke a key so it is refused from now on"""
			revokeApiKey(rowId: UUID!): Boolean!
		}
	`,
  resolvers: {
    Mutation: {
      createApiKey: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: {
              input: {
                organizationId: string;
                name: string;
                scopes?: string[] | null;
              };
            },
            context: {
              observer?: unknown;
              organizationIds?: string[];
              organizations?: { id: string; roles: string[] }[];
            },
          ) => {
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { API_KEY_PEPPER } = await import("lib/config/env.config");
            const { assertWorkspaceAdmin } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { PEOPLE_READ_SCOPE, WORKSPACE_KEY_SCOPES, createApiKey } =
              await import("lib/apiKeys");

            const { organizationId } = args.input;
            assertWorkspaceAdmin(context, organizationId);

            if (!API_KEY_PEPPER) {
              throw new GraphQLError("API keys are not enabled on this server");
            }

            const name = args.input.name.trim();
            if (!name || name.length > 80) {
              throw new GraphQLError(
                "Name the key in 1 to 80 characters, e.g. Herald",
              );
            }

            const scopes = [
              ...new Set(args.input.scopes ?? [PEOPLE_READ_SCOPE]),
            ];
            const unknown = scopes.filter(
              (scope) => !WORKSPACE_KEY_SCOPES.includes(scope),
            );
            if (scopes.length === 0 || unknown.length > 0) {
              throw new GraphQLError(
                `Choose from the available scopes: ${WORKSPACE_KEY_SCOPES.join(", ")}`,
              );
            }

            return createApiKey(dbPool, API_KEY_PEPPER, {
              organizationId,
              name,
              scopes,
            });
          },
        [],
      ),

      revokeApiKey: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { rowId: string },
            context: {
              observer?: unknown;
              organizationIds?: string[];
              organizations?: { id: string; roles: string[] }[];
            },
          ) => {
            const { sql } = await import("drizzle-orm");
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess, assertWorkspaceAdmin } =
              await import("lib/graphql/workspaceAccess");
            const { revokeApiKey } = await import("lib/apiKeys");

            const key = (
              await dbPool.execute(
                sql`SELECT organization_id FROM api_key WHERE id = ${args.rowId}`,
              )
            ).rows[0] as { organization_id: string } | undefined;
            if (!key) {
              // Only a trusted service learns that the key does not exist
              assertWorkspaceAccess(context, null);
              throw new GraphQLError("API key not found");
            }
            assertWorkspaceAdmin(context, key.organization_id);

            await revokeApiKey(dbPool, args.rowId);
            return true;
          },
        [],
      ),
    },
  },
});

export default ApiKeysPlugin;
