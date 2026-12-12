import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * The workspace's Herald connection, and the campaigns sent from Mantle before
 * email moved to Herald (read-only history; Herald now writes and sends).
 *
 * - `connectHerald` (owners and admins): store the workspace's Herald API key,
 *   register the webhook Herald reports delivery and engagement to, and give
 *   Herald a key to read the workspace's people (Mantle contacts in Herald)
 * - `linkHeraldContacts` (owners and admins): retry giving Herald that key
 *   with the stored connection, without entering the Herald key again
 * - `emailSending`: whether Herald is connected, and from which domains
 * - `connectReplyMailbox` (owners and admins): the IMAP mailbox replies to
 *   Mantle campaigns land in, so recipients who write back are marked replied
 *   (and those a bounce notice there reports are marked bounced)
 * - `checkCampaignReplies`: look for replies and bounce notices now instead of
 *   waiting for the background check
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
			"""Whether a reply mailbox is connected, so replies are tracked"""
			replyTracking: Boolean!
			"""Whether Herald can read this workspace's contacts for its audiences"""
			contactsLinked: Boolean!
		}

		input ConnectReplyMailboxInput {
			organizationId: String!
			host: String!
			port: Int!
			username: String!
			password: String!
		}

		extend type Query {
			emailSending(organizationId: String!): EmailSendingStatus!
		}

		extend type Mutation {
			connectHerald(input: ConnectHeraldInput!): EmailSendingStatus!
			"""Make the workspace's contacts available in Herald again"""
			linkHeraldContacts(organizationId: String!): EmailSendingStatus!
			connectReplyMailbox(input: ConnectReplyMailboxInput!): EmailSendingStatus!
			"""Mark recipients who replied; returns how many were newly marked"""
			checkCampaignReplies(campaignId: UUID!): Int!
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
            const { mailboxCredentials } = await import(
              "lib/emailCampaigns/replies"
            );
            const { verifiedDomains } = await import("lib/herald/client");

            assertWorkspaceAccess(context, args.organizationId);
            const replyTracking = !!(await mailboxCredentials(
              dbPool,
              args.organizationId,
            ));
            const credentials = await heraldCredentials(
              dbPool,
              args.organizationId,
            );
            if (!credentials) {
              return {
                connected: false,
                domains: [],
                replyTracking,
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
                replyTracking,
                contactsLinked: linked,
              };
            } catch {
              // A revoked key or a Herald outage: still connected, no domains
              return {
                connected: true,
                domains: [],
                replyTracking,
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
            const { HeraldError, createWebhook, verifiedDomains } =
              await import("lib/herald/client");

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
              const webhook = await createWebhook(
                apiKey,
                `${API_PUBLIC_URL.replace(/\/$/, "")}/webhooks/herald/${organizationId}`,
              );
              // The Mantle key stays with the Herald account it was given to:
              // reconnecting the same account keeps it until it is rotated,
              // switching accounts revokes it
              const previous = await heraldCredentials(dbPool, organizationId);
              const sameAccount = previous?.apiKey === apiKey;
              const credentials = JSON.stringify({
                apiKey,
                webhookId: webhook.webhookId,
                webhookSecret: webhook.secret,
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
                  err instanceof Error ? err.message : err,
                );
              }

              const { mailboxCredentials } = await import(
                "lib/emailCampaigns/replies"
              );
              return {
                connected: true,
                domains,
                replyTracking: !!(await mailboxCredentials(
                  dbPool,
                  organizationId,
                )),
                contactsLinked,
              };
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
            const { mailboxCredentials } = await import(
              "lib/emailCampaigns/replies"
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
            return {
              connected: true,
              domains,
              replyTracking: !!(await mailboxCredentials(
                dbPool,
                organizationId,
              )),
              contactsLinked: true,
            };
          },
        [],
      ),

      connectReplyMailbox: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: {
              input: {
                organizationId: string;
                host: string;
                port: number;
                username: string;
                password: string;
              };
            },
            context: {
              observer?: unknown;
              organizationIds?: string[];
              organizations?: { id: string; roles: string[] }[];
            },
          ) => {
            const { sql } = await import("drizzle-orm");
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAdmin } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { heraldCredentials } = await import("lib/emailCampaigns");
            const { contactsLinked } = await import(
              "lib/emailCampaigns/heraldContacts"
            );
            const { IMAP_PROVIDER, verifyMailbox } = await import(
              "lib/emailCampaigns/replies"
            );

            const { organizationId } = args.input;
            assertWorkspaceAdmin(context, organizationId);

            const credentials = {
              host: args.input.host.trim(),
              port: args.input.port,
              username: args.input.username.trim(),
              password: args.input.password,
            };
            if (!credentials.host || !credentials.username) {
              throw new GraphQLError("Enter the mailbox server and username");
            }

            try {
              await verifyMailbox(credentials);
            } catch {
              throw new GraphQLError(
                "Could not sign in to the mailbox: check the server, port, username and password",
              );
            }

            await dbPool.execute(
              sql`INSERT INTO channel_connection (organization_id, provider, status, credentials)
                  VALUES (${organizationId}, ${IMAP_PROVIDER}, 'active', ${JSON.stringify(credentials)}::jsonb)
                  ON CONFLICT (organization_id, provider)
                  DO UPDATE SET credentials = EXCLUDED.credentials,
                                status = 'active', updated_at = now()`,
            );

            const herald = await heraldCredentials(dbPool, organizationId);
            return {
              connected: !!herald,
              domains: [],
              replyTracking: true,
              contactsLinked: await contactsLinked(
                dbPool,
                organizationId,
                herald?.mantleKeyId,
              ),
            };
          },
        [],
      ),

      checkCampaignReplies: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { campaignId: string },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { sql } = await import("drizzle-orm");
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { checkReplies } = await import("lib/emailCampaigns/replies");

            const campaign = (
              await dbPool.execute(
                sql`SELECT organization_id FROM email_campaign WHERE id = ${args.campaignId}`,
              )
            ).rows[0] as { organization_id: string } | undefined;
            assertWorkspaceAccess(context, campaign?.organization_id ?? null);
            if (!campaign) throw new GraphQLError("Campaign not found");

            try {
              const { replied } = await checkReplies(
                dbPool,
                campaign.organization_id,
                { campaignId: args.campaignId },
              );
              return replied;
            } catch {
              throw new GraphQLError(
                "Could not check the mailbox for replies right now",
              );
            }
          },
        [],
      ),
    },
  },
});

export default EmailCampaignsPlugin;
