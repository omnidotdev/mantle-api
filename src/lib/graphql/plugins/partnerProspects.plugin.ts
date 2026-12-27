import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

import type { Observer } from "lib/graphql/plugins/authentication.plugin";

type Caller = {
  observer?: Observer | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

/**
 * Partners module: prospects. `preparePartnerInvite` gets a workspace ready
 * to invite the contacts tagged `partner prospect` from Herald: a "Partner
 * prospects" contact view, its Herald audience, and a "Partner invite"
 * template with the program's deal. The owner writes and sends the campaign
 * in Herald; nothing is sent from Mantle. Owners and admins, Partners on
 */
const PartnerProspectsPlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		type PreparePartnerInvitePayload {
			"""The "Partner prospects" contact view (contacts tagged partner prospect)"""
			savedViewId: UUID!
			"""The Herald audience that reads the view"""
			audienceId: String!
			"""The "Partner invite" template in Herald"""
			templateId: String!
			"""Whether the template was made just now; an existing one is kept as edited"""
			templateCreated: Boolean!
		}

		extend type Mutation {
			"""
			Get ready to invite partner prospects from Herald: their contact
			view, its Herald audience and the invite template. Sends nothing.
			Owners and admins, with Partners on.
			"""
			preparePartnerInvite(organizationId: String!): PreparePartnerInvitePayload!
		}
	`,
  resolvers: {
    Mutation: {
      preparePartnerInvite: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { organizationId: string },
            context: Caller,
          ) => {
            const { GraphQLError } = await import("graphql");
            const { dbPool } = await import("lib/db/db");
            const { assertWorkspaceAdmin } = await import("lib/authz");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { assertModuleEnabled } = await import("lib/modules");
            const { HeraldError } = await import("lib/herald/client");
            const { preparePartnerInvite } = await import(
              "lib/partners/prospects"
            );
            const { PartnerLedgerError } = await import("lib/partners/store");

            assertWorkspaceAccess(context, args.organizationId);
            await assertWorkspaceAdmin(context, args.organizationId);
            await assertModuleEnabled(dbPool, args.organizationId, "partners");

            try {
              return await preparePartnerInvite(dbPool, {
                organizationId: args.organizationId,
                senderName:
                  typeof context.observer?.name === "string"
                    ? context.observer.name
                    : null,
              });
            } catch (err) {
              if (err instanceof PartnerLedgerError)
                throw new GraphQLError(err.message, {
                  extensions: { code: err.code },
                });
              if (err instanceof HeraldError) {
                const { default: describeError } = await import(
                  "lib/logging/describeError"
                );
                console.warn(
                  `[partners] ${args.organizationId}: preparing the partner invite failed (${describeError(err)})`,
                );
                throw new GraphQLError(
                  "Herald is not available right now. Try again in a few minutes.",
                  { extensions: { code: "HERALD_UNAVAILABLE" } },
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

export default PartnerProspectsPlugin;
