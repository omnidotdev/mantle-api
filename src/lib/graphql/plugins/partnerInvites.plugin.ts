import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, lambda, object, sideEffect } from "postgraphile/grafast";

import { portalUrlOf } from "lib/partners/portalRoutes";

import type { InviteInput } from "lib/partners/invites";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: { id?: string } | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

/** Authorize, then invite someone, returning the invite's id */
const invitePartner = EXPORTABLE(
  () =>
    async (input: InviteInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { invitePartner } = await import("lib/partners/invites");
      const { PartnerLedgerError } = await import("lib/partners/store");

      assertWorkspaceAccess(caller, input.organizationId);
      await assertWorkspaceAdmin(caller, input.organizationId);
      await assertModuleEnabled(dbPool, input.organizationId, "partners");

      try {
        return await invitePartner(dbPool, input);
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [],
);

/**
 * Partners module: invites. `invitePartner` makes an invite, whose link is the
 * program's `dashboardUrl` followed by `/join/` and the invite's id, for the
 * owner to send. Deleting the application cancels it
 */
const PartnerInvitesPlugin = makeExtendSchemaPlugin((build) => {
  const applications = build.input.pgRegistry.pgResources.partner_application;
  if (!applications) throw new Error("partner_application resource not found");

  return {
    typeDefs: gql`
      input InvitePartnerInput {
        organizationId: String!
        programId: UUID!
        name: String!
        email: String!
        """How they will be paid, which they confirm, e.g. Zelle"""
        payoutMethod: String!
      }

      type InvitePartnerPayload {
        partnerApplication: PartnerApplication
      }

      extend type PartnerProgram {
        """The address its partners sign in at, when it has one"""
        dashboardUrl: String
      }

      extend type Mutation {
        """
        Invite someone to a program. They sign in on the partner site and send
        their own details, which then wait for review. Inviting them again
        renews the same link. Sends nothing. Owners and admins, with Partners
        on.
        """
        invitePartner(input: InvitePartnerInput!): InvitePartnerPayload
      }
    `,
    plans: {
      PartnerProgram: {
        dashboardUrl: EXPORTABLE(
          (lambda, portalUrlOf) => ($program: { get: (key: string) => Step }) =>
            lambda($program.get("id"), (id) => portalUrlOf(String(id))),
          [lambda, portalUrlOf],
        ),
      },
      Mutation: {
        invitePartner: EXPORTABLE(
          (context, invitePartner, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  invitePartner(input as InviteInput, caller),
              );

              return object({ applicationId: $id });
            },
          [context, invitePartner, object, sideEffect],
        ),
      },
      InvitePartnerPayload: {
        partnerApplication: EXPORTABLE(
          (applications) => ($payload: { get: (key: string) => Step }) =>
            applications.get({ id: $payload.get("applicationId") }),
          [applications],
        ),
      },
    },
  };
});

export default PartnerInvitesPlugin;
