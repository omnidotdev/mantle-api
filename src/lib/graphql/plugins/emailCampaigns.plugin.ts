import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * Email campaigns sent through Herald.
 *
 * - `connectHerald` (owners and admins): store the workspace's Herald API key
 *   and register the webhook Herald reports delivery and engagement to
 * - `emailSending`: whether the workspace can send, and from which domains
 * - `addEmailCampaignRecipients`: put contacts on a draft campaign
 * - `sendEmailCampaign`: send a test copy to one address, or send the campaign
 *   to every pending recipient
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
		}

		input AddEmailCampaignRecipientsInput {
			campaignId: UUID!
			personIds: [UUID!]!
		}

		type AddEmailCampaignRecipientsPayload {
			added: Int!
			"""Contacts without an email, or already on the campaign"""
			skipped: Int!
		}

		input SendEmailCampaignInput {
			campaignId: UUID!
			"""Send one preview copy here instead of sending the campaign"""
			testEmail: String
		}

		type SendEmailCampaignPayload {
			sent: Int!
			failed: Int!
		}

		extend type Query {
			emailSending(organizationId: String!): EmailSendingStatus!
		}

		extend type Mutation {
			connectHerald(input: ConnectHeraldInput!): EmailSendingStatus!
			addEmailCampaignRecipients(
				input: AddEmailCampaignRecipientsInput!
			): AddEmailCampaignRecipientsPayload!
			sendEmailCampaign(input: SendEmailCampaignInput!): SendEmailCampaignPayload!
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
            const { verifiedDomains } = await import("lib/herald/client");

            assertWorkspaceAccess(context, args.organizationId);
            const credentials = await heraldCredentials(
              dbPool,
              args.organizationId,
            );
            if (!credentials) return { connected: false, domains: [] };

            try {
              return {
                connected: true,
                domains: await verifiedDomains(credentials.apiKey),
              };
            } catch {
              // A revoked key or a Herald outage: still connected, no domains
              return { connected: true, domains: [] };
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
            const { HERALD_PROVIDER } = await import("lib/emailCampaigns");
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
              const credentials = JSON.stringify({
                apiKey,
                webhookId: webhook.webhookId,
                webhookSecret: webhook.secret,
              });

              await dbPool.execute(
                sql`INSERT INTO channel_connection (organization_id, provider, status, credentials)
                    VALUES (${organizationId}, ${HERALD_PROVIDER}, 'active', ${credentials}::jsonb)
                    ON CONFLICT (organization_id, provider)
                    DO UPDATE SET credentials = EXCLUDED.credentials,
                                  status = 'active', updated_at = now()`,
              );

              return { connected: true, domains };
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

      addEmailCampaignRecipients: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { input: { campaignId: string; personIds: string[] } },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { sql } = await import("drizzle-orm");
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { addRecipients } = await import("lib/emailCampaigns");

            const campaign = (
              await dbPool.execute(
                sql`SELECT organization_id, status FROM email_campaign
                     WHERE id = ${args.input.campaignId}`,
              )
            ).rows[0] as
              | { organization_id: string; status: string }
              | undefined;
            assertWorkspaceAccess(context, campaign?.organization_id ?? null);
            if (!campaign) throw new GraphQLError("Campaign not found");
            if (campaign.status !== "draft") {
              throw new GraphQLError(
                "Recipients can only be added before the campaign is sent",
              );
            }

            return addRecipients(
              dbPool,
              args.input.campaignId,
              campaign.organization_id,
              args.input.personIds,
            );
          },
        [],
      ),

      sendEmailCampaign: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { input: { campaignId: string; testEmail?: string | null } },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { sql } = await import("drizzle-orm");
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const {
              addressDomain,
              heraldCredentials,
              sendTest,
              sendToRecipients,
            } = await import("lib/emailCampaigns");
            const { HeraldError, verifiedDomains } = await import(
              "lib/herald/client"
            );

            const row = (
              await dbPool.execute(
                sql`SELECT id, organization_id, status, from_address, reply_to,
                           subject, html, text
                      FROM email_campaign WHERE id = ${args.input.campaignId}`,
              )
            ).rows[0] as
              | {
                  id: string;
                  organization_id: string;
                  status: string;
                  from_address: string;
                  reply_to: string | null;
                  subject: string;
                  html: string;
                  text: string;
                }
              | undefined;
            assertWorkspaceAccess(context, row?.organization_id ?? null);
            if (!row) throw new GraphQLError("Campaign not found");

            const credentials = await heraldCredentials(
              dbPool,
              row.organization_id,
            );
            if (!credentials) {
              throw new GraphQLError(
                "Connect Herald in Settings before sending email",
              );
            }

            const campaign = {
              id: row.id,
              fromAddress: row.from_address,
              replyTo: row.reply_to,
              subject: row.subject,
              html: row.html,
              text: row.text,
            };

            try {
              const domain = addressDomain(campaign.fromAddress);
              const domains = await verifiedDomains(credentials.apiKey);
              if (!domain || !domains.includes(domain)) {
                throw new GraphQLError(
                  `The from address must use a verified domain (${domains.join(", ") || "none yet"})`,
                );
              }

              const testEmail = args.input.testEmail?.trim();
              if (testEmail) {
                const result = await sendTest(
                  dbPool,
                  credentials.apiKey,
                  campaign,
                  testEmail,
                );
                if (!result.ok) {
                  throw new GraphQLError(`Test not sent: ${result.error}`);
                }
                return { sent: 1, failed: 0 };
              }

              // Claim the campaign so two clicks never send it twice
              const claimed = await dbPool.execute(
                sql`UPDATE email_campaign SET status = 'sending', updated_at = now()
                     WHERE id = ${campaign.id} AND status = 'draft'
                     RETURNING id`,
              );
              if (claimed.rows.length === 0) {
                throw new GraphQLError("This campaign was already sent");
              }

              let outcome: { sent: number; failed: number };
              try {
                outcome = await sendToRecipients(
                  dbPool,
                  credentials.apiKey,
                  campaign,
                );
              } catch (err) {
                // Back to draft: a retry sends only the recipients still pending
                await dbPool.execute(
                  sql`UPDATE email_campaign SET status = 'draft', updated_at = now()
                       WHERE id = ${campaign.id}`,
                );
                throw err;
              }

              await dbPool.execute(
                sql`UPDATE email_campaign
                       SET status = 'sent', sent_at = now(), updated_at = now()
                     WHERE id = ${campaign.id}`,
              );
              return outcome;
            } catch (err) {
              if (err instanceof HeraldError) {
                throw new GraphQLError(
                  "Email could not be sent right now. Try again shortly",
                );
              }
              throw err;
            }
          },
        [],
      ),
    },
  },
});

export default EmailCampaignsPlugin;
