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
 * - `connectReplyMailbox` (owners and admins): the IMAP mailbox replies land
 *   in, so recipients who write back are marked replied
 * - `checkCampaignReplies`: look for replies now instead of waiting for the
 *   background check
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
		}

		input ConnectReplyMailboxInput {
			organizationId: String!
			host: String!
			port: Int!
			username: String!
			password: String!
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
			"""Send at this time instead of now (the campaign waits as scheduled)"""
			sendAt: Datetime
		}

		type SendEmailCampaignPayload {
			sent: Int!
			failed: Int!
			"""When the campaign will go out, when it was scheduled"""
			scheduledAt: Datetime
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
			"""Return a scheduled campaign to draft, so it does not go out"""
			cancelScheduledEmailCampaign(campaignId: UUID!): Boolean!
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
              return { connected: false, domains: [], replyTracking };
            }

            try {
              return {
                connected: true,
                domains: await verifiedDomains(credentials.apiKey),
                replyTracking,
              };
            } catch {
              // A revoked key or a Herald outage: still connected, no domains
              return { connected: true, domains: [], replyTracking };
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
            if (
              campaign.status !== "draft" &&
              campaign.status !== "scheduled"
            ) {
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

            return {
              connected: !!(await heraldCredentials(dbPool, organizationId)),
              domains: [],
              replyTracking: true,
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
              return await checkReplies(dbPool, campaign.organization_id, {
                campaignId: args.campaignId,
              });
            } catch {
              throw new GraphQLError(
                "Could not check the mailbox for replies right now",
              );
            }
          },
        [],
      ),

      sendEmailCampaign: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: {
              input: {
                campaignId: string;
                testEmail?: string | null;
                sendAt?: string | null;
              };
            },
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
              sendCampaignNow,
              sendTest,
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

              // A future time schedules the campaign; the scheduler sends it then
              const sendAtMs = args.input.sendAt
                ? Date.parse(args.input.sendAt)
                : Number.NaN;
              if (args.input.sendAt && Number.isNaN(sendAtMs)) {
                throw new GraphQLError("Choose a valid date and time");
              }
              if (!Number.isNaN(sendAtMs) && sendAtMs > Date.now() + 60_000) {
                const scheduledAt = new Date(sendAtMs).toISOString();
                const scheduled = await dbPool.execute(
                  sql`UPDATE email_campaign
                         SET status = 'scheduled', scheduled_at = ${scheduledAt}::timestamptz,
                             updated_at = now()
                       WHERE id = ${campaign.id} AND status IN ('draft', 'scheduled')
                       RETURNING id`,
                );
                if (scheduled.rows.length === 0) {
                  throw new GraphQLError("This campaign was already sent");
                }
                return { sent: 0, failed: 0, scheduledAt };
              }

              const outcome = await sendCampaignNow(
                dbPool,
                credentials.apiKey,
                campaign,
              );
              if (!outcome) {
                throw new GraphQLError("This campaign was already sent");
              }
              return { ...outcome, scheduledAt: null };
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

      cancelScheduledEmailCampaign: EXPORTABLE(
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

            const campaign = (
              await dbPool.execute(
                sql`SELECT organization_id FROM email_campaign WHERE id = ${args.campaignId}`,
              )
            ).rows[0] as { organization_id: string } | undefined;
            assertWorkspaceAccess(context, campaign?.organization_id ?? null);
            if (!campaign) throw new GraphQLError("Campaign not found");

            const cancelled = await dbPool.execute(
              sql`UPDATE email_campaign
                     SET status = 'draft', scheduled_at = NULL, updated_at = now()
                   WHERE id = ${args.campaignId} AND status = 'scheduled'
                   RETURNING id`,
            );
            if (cancelled.rows.length === 0) {
              throw new GraphQLError("This campaign is not scheduled");
            }
            return true;
          },
        [],
      ),
    },
  },
});

export default EmailCampaignsPlugin;
