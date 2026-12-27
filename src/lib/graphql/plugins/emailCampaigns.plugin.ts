import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * The workspace's Herald connection. Herald writes and sends email and keeps
 * its delivery, engagement, and reply events; Mantle reads them live
 * (`heraldEmailActivity`). Campaigns sent from Mantle before the move are
 * read-only history.
 *
 * - `connectHerald` (owners and admins): store the workspace's Herald API key
 *   and give Herald a key to read the workspace's people (Mantle contacts in
 *   Herald)
 * - `linkHeraldContacts` (owners and admins): retry giving Herald that key
 *   with the stored connection, without entering the Herald key again
 * - `emailSending`: whether Herald is connected, and from which domains
 */
const EmailCampaignsPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		input ConnectHeraldInput {
			organizationId: String!
			apiKey: String!
		}

		type EmailSendingStatus {
			connected: Boolean!
			"""Domains Herald has verified for sending"""
			domains: [String!]!
			"""Whether Herald can read this workspace's contacts for its audiences"""
			contactsLinked: Boolean!
		}

		extend type Query {
			emailSending(organizationId: String!): EmailSendingStatus!
		}

		extend type Mutation {
			connectHerald(input: ConnectHeraldInput!): EmailSendingStatus!
			"""Make the workspace's contacts available in Herald again"""
			linkHeraldContacts(organizationId: String!): EmailSendingStatus!
		}
	`,
  resolvers: {
    Query: {
      emailSending: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { organizationId: string },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { heraldCredentials } = await import("lib/emailCampaigns");
            const { contactsLinked } = await import(
              "lib/emailCampaigns/heraldContacts"
            );
            const { verifiedDomains } = await import("lib/herald/client");

            assertWorkspaceAccess(context, args.organizationId);
            const credentials = await heraldCredentials(
              dbPool,
              args.organizationId,
            );
            if (!credentials) {
              return {
                connected: false,
                domains: [],
                contactsLinked: false,
              };
            }

            const linked = await contactsLinked(
              dbPool,
              args.organizationId,
              credentials.mantleKeyId,
            );
            try {
              return {
                connected: true,
                domains: await verifiedDomains(credentials.apiKey),
                contactsLinked: linked,
              };
            } catch {
              // A revoked key or a Herald outage: still connected, no domains
              return {
                connected: true,
                domains: [],
                contactsLinked: linked,
              };
            }
          },
        [],
      ),
    },
    Mutation: {
      connectHerald: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { input: { organizationId: string; apiKey: string } },
            context: {
              observer?: unknown;
              organizationIds?: string[];
              organizations?: { id: string; roles: string[] }[];
            },
          ) => {
            const { sql } = await import("drizzle-orm");
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { API_PUBLIC_URL } = await import("lib/config/env.config");
            const { assertWorkspaceAdmin } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { HERALD_PROVIDER, heraldCredentials } = await import(
              "lib/emailCampaigns"
            );
            const { revokeApiKey } = await import("lib/apiKeys");
            const { linkHeraldContacts } = await import(
              "lib/emailCampaigns/heraldContacts"
            );
            const { default: describeError } = await import(
              "lib/logging/describeError"
            );
            const { HeraldError, verifiedDomains } = await import(
              "lib/herald/client"
            );

            const { organizationId } = args.input;
            const apiKey = args.input.apiKey.trim();
            assertWorkspaceAdmin(context, organizationId);

            if (!API_PUBLIC_URL) {
              throw new GraphQLError(
                "Email sending is not set up on this server",
              );
            }

            try {
              const domains = await verifiedDomains(apiKey);
              // The Mantle key stays with the Herald account it was given to:
              // reconnecting the same account keeps it until it is rotated,
              // switching accounts revokes it
              const previous = await heraldCredentials(dbPool, organizationId);
              const sameAccount = previous?.apiKey === apiKey;
              const credentials = JSON.stringify({
                apiKey,
                ...(sameAccount && previous?.mantleKeyId
                  ? { mantleKeyId: previous.mantleKeyId }
                  : {}),
              });

              await dbPool.execute(
                sql`INSERT INTO channel_connection (organization_id, provider, status, credentials)
                    VALUES (${organizationId}, ${HERALD_PROVIDER}, 'active', ${credentials}::jsonb)
                    ON CONFLICT (organization_id, provider)
                    DO UPDATE SET credentials = EXCLUDED.credentials,
                                  status = 'active', updated_at = now()`,
              );
              if (!sameAccount && previous?.mantleKeyId) {
                await revokeApiKey(dbPool, previous.mantleKeyId);
              }

              let contactsLinked = false;
              try {
                contactsLinked = await linkHeraldContacts(
                  dbPool,
                  organizationId,
                  apiKey,
                );
              } catch (err) {
                // Email sending is connected either way; Settings offers a retry
                console.warn(
                  "Could not link Mantle contacts to Herald:",
                  describeError(err),
                );
              }

              return { connected: true, domains, contactsLinked };
            } catch (err) {
              if (err instanceof HeraldError) {
                throw new GraphQLError(
                  "Could not connect: check the Herald API key and try again",
                );
              }
              throw err;
            }
          },
        [],
      ),

      linkHeraldContacts: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { organizationId: string },
            context: {
              observer?: unknown;
              organizationIds?: string[];
              organizations?: { id: string; roles: string[] }[];
            },
          ) => {
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { API_KEY_PEPPER, API_PUBLIC_URL } = await import(
              "lib/config/env.config"
            );
            const { assertWorkspaceAdmin } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { heraldCredentials } = await import("lib/emailCampaigns");
            const { linkHeraldContacts } = await import(
              "lib/emailCampaigns/heraldContacts"
            );
            const { verifiedDomains } = await import("lib/herald/client");

            const { organizationId } = args;
            assertWorkspaceAdmin(context, organizationId);

            const credentials = await heraldCredentials(dbPool, organizationId);
            if (!credentials) {
              throw new GraphQLError("Connect Herald in Settings first");
            }
            if (!API_KEY_PEPPER || !API_PUBLIC_URL) {
              throw new GraphQLError(
                "Sharing contacts with Herald is not set up on this server",
              );
            }

            const linked = await linkHeraldContacts(
              dbPool,
              organizationId,
              credentials.apiKey,
            );
            if (!linked) {
              throw new GraphQLError(
                "Could not make contacts available in Herald. Try again shortly",
              );
            }

            let domains: string[] = [];
            try {
              domains = await verifiedDomains(credentials.apiKey);
            } catch {
              // A Herald outage: the link stands, domains show on the next load
            }
            return { connected: true, domains, contactsLinked: true };
          },
        [],
      ),
    },
  },
});

export default EmailCampaignsPlugin;
