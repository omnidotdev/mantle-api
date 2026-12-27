import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * `heraldEmailActivity`: the email Herald sent the workspace's people, read
 * live from Herald with the workspace's Herald key. Herald owns sending and
 * its results and Mantle owns the people, so Mantle shows this (a contact's
 * email history, the People map) without keeping a copy. A workspace that has
 * not connected Herald reads as not connected, with no activity
 */
const HeraldEmailActivityPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		"""One email Herald sent a contact"""
		type HeraldEmailCopy {
			messageId: String!
			personId: String!
			email: String!
			broadcastId: String
			"""The Herald broadcast's name, null once it is deleted"""
			broadcastName: String
			subject: String!
			"""
			sent, delivered, opened, replied, bounced, complained, or failed
			"""
			state: String!
			sentAt: Datetime!
			openedAt: Datetime
			openCount: Int!
			clickedAt: Datetime
			repliedAt: Datetime
		}

		type HeraldEmailActivity {
			"""Whether the workspace has connected Herald"""
			connected: Boolean!
			"""Newest first"""
			copies: [HeraldEmailCopy!]!
			hasMore: Boolean!
		}

		extend type Query {
			"""
			Email Herald sent this workspace's contacts, newest first, for one
			contact or all of them, since a time. At most 500 per page
			"""
			heraldEmailActivity(
				organizationId: String!
				personId: UUID
				since: Datetime
				first: Int = 100
				offset: Int = 0
			): HeraldEmailActivity!
		}
	`,
  resolvers: {
    Query: {
      heraldEmailActivity: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: {
              organizationId: string;
              personId?: string | null;
              since?: string | null;
              first?: number | null;
              offset?: number | null;
            },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { heraldCredentials } = await import("lib/emailCampaigns");
            const { emailActivity } = await import("lib/herald/client");

            assertWorkspaceAccess(context, args.organizationId);
            const credentials = await heraldCredentials(
              dbPool,
              args.organizationId,
            );
            if (!credentials)
              return { connected: false, copies: [], hasMore: false };

            try {
              const page = await emailActivity(credentials.apiKey, {
                personId: args.personId ?? null,
                since: args.since ?? null,
                first: Math.min(Math.max(args.first ?? 100, 1), 500),
                offset: Math.max(args.offset ?? 0, 0),
              });
              return {
                connected: true,
                hasMore: page.hasMore,
                copies: page.copies.map((copy) => ({
                  ...copy,
                  personId: copy.mantlePersonId,
                  email: copy.address,
                })),
              };
            } catch (error) {
              const { default: describeError } = await import(
                "lib/logging/describeError"
              );
              console.error("[Mantle API] herald_email_activity_error", {
                organizationId: args.organizationId,
                error: describeError(error),
              });
              throw new GraphQLError(
                "Couldn't load email activity from Herald",
                {
                  extensions: { code: "HERALD_UNAVAILABLE" },
                },
              );
            }
          },
        [],
      ),
    },
  },
});

export default HeraldEmailActivityPlugin;
