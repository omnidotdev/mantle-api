import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";

/**
 * `keystoneFormMessage`: the message a contact sent through a form on one of
 * the workspace's Keystone sites, read live from the site's inbox. Keystone
 * owns form messages and Mantle owns the people, so Mantle keeps only a
 * reference (a `keystone.form` person activity) and shows the message from
 * Keystone. A message deleted from the inbox reads as `deleted`; one Keystone
 * cannot answer for right now reads as `unavailable`
 */
const KeystoneFormMessagePlugin = makeExtendSchemaPlugin({
  typeDefs: gql`
		"""A Keystone site form message, read live from the site's inbox"""
		type KeystoneFormMessage {
			"""found, deleted (removed from the site's inbox), or unavailable"""
			status: String!
			siteName: String
			formName: String
			submittedAt: Datetime
			message: String
		}

		extend type Query {
			"""
			The message behind one of a contact's Keystone form activities, read
			live from Keystone
			"""
			keystoneFormMessage(
				organizationId: String!
				activityId: UUID!
			): KeystoneFormMessage!
		}
	`,
  resolvers: {
    Query: {
      keystoneFormMessage: EXPORTABLE(
        () =>
          async (
            _parent: unknown,
            args: { organizationId: string; activityId: string },
            context: { observer?: unknown; organizationIds?: string[] },
          ) => {
            const { and, eq } = await import("drizzle-orm");
            const { dbPool } = await import("lib/db/db");
            const { personActivityTable } = await import("lib/db/schema");
            const { assertWorkspaceAccess } = await import(
              "lib/graphql/workspaceAccess"
            );
            const { readFormMessage } = await import(
              "lib/keystone/formSubmissions"
            );

            assertWorkspaceAccess(context, args.organizationId);

            const [activity] = await dbPool
              .select({
                sourceId: personActivityTable.sourceId,
                formName: personActivityTable.formName,
                occurredAt: personActivityTable.occurredAt,
              })
              .from(personActivityTable)
              .where(
                and(
                  eq(personActivityTable.id, args.activityId),
                  eq(personActivityTable.organizationId, args.organizationId),
                  eq(personActivityTable.source, "keystone.form"),
                ),
              )
              .limit(1);

            const reference = {
              siteName: null,
              formName: activity?.formName ?? null,
              submittedAt: activity?.occurredAt ?? null,
              message: null,
            };

            if (!activity) return { status: "deleted", ...reference };

            try {
              // only the message: showing it never fetches the sender's details
              const read = await readFormMessage(
                args.organizationId,
                activity.sourceId,
              );

              if (read.status === "gone")
                return { status: "deleted", ...reference };

              return {
                status: "found",
                siteName: read.message.siteName || null,
                formName: read.message.formName || reference.formName,
                submittedAt: read.message.submittedAt || reference.submittedAt,
                message: read.message.message ?? null,
              };
            } catch (error) {
              const { default: describeError } = await import(
                "lib/logging/describeError"
              );
              console.error("[Mantle API] keystone_form_message_error", {
                organizationId: args.organizationId,
                error: describeError(error),
              });

              return { status: "unavailable", ...reference };
            }
          },
        [],
      ),
    },
  },
});

export default KeystoneFormMessagePlugin;
