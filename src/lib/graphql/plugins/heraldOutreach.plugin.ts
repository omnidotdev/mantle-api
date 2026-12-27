import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * `startHeraldEmail`: start an email to a saved view's contacts (or every
 * contact) in Herald. Herald owns composing, approval, and sending, so Mantle
 * only hands Herald the audience that reads the view, creating it the first
 * time, and the app opens Herald's editor on it
 */
const HeraldOutreachPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		type StartHeraldEmailPayload {
			"""The Herald audience that reads the view's contacts"""
			audienceId: String!
			"""Whether the audience was made just now"""
			created: Boolean!
		}

		extend type Mutation {
			"""
			Get (or make) the Herald audience for a saved contact view, or for every
			contact without one, to write an email to it in Herald
			"""
			startHeraldEmail(
				organizationId: String!
				savedViewId: UUID
			): StartHeraldEmailPayload!
		}
	`,
  resolvers: {
    Mutation: {
      startHeraldEmail: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { organizationId: string; savedViewId?: string | null },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { GraphQLError } = await import("graphql");
            const { sql } = await import("drizzle-orm");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { heraldCredentials } = await import("lib/emailCampaigns");
            const { outreachAudience } = await import("lib/herald/client");

            assertWorkspaceAccess(context, args.organizationId);

            let name = "All Mantle contacts";
            const viewId = args.savedViewId ?? null;
            if (viewId) {
              const view = await dbPool.execute(
                sql`SELECT name FROM saved_view
                     WHERE id = ${viewId}
                       AND organization_id = ${args.organizationId}
                       AND entity = 'person'`,
              );
              const row = view.rows[0] as { name: string } | undefined;
              if (!row)
                throw new GraphQLError("That view could not be found", {
                  extensions: { code: "NOT_FOUND" },
                });
              name = row.name;
            }

            const credentials = await heraldCredentials(
              dbPool,
              args.organizationId,
            );
            if (!credentials)
              throw new GraphQLError("Connect Herald in Settings first", {
                extensions: { code: "HERALD_NOT_CONNECTED" },
              });

            try {
              const audience = await outreachAudience(credentials.apiKey, {
                viewId,
                name,
              });
              return { audienceId: audience.id, created: audience.created };
            } catch (error) {
              const { default: describeError } = await import(
                "lib/logging/describeError"
              );
              console.error("[Mantle API] start_herald_email_error", {
                organizationId: args.organizationId,
                error: describeError(error),
              });
              throw new GraphQLError(
                "Couldn't start the email in Herald. Check that Herald is connected and can read your contacts in Settings.",
                { extensions: { code: "HERALD_UNAVAILABLE" } },
              );
            }
          },
        [],
      ),
    },
  },
});

export default HeraldOutreachPlugin;
