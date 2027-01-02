import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { access, context, object, sideEffect } from "postgraphile/grafast";

import type { ApplicationInput } from "lib/partners/applications";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: { id?: string; apiKeyId?: string } | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

type SubmitInput = ApplicationInput & { organizationId?: string | null };

type ReviewInput = {
  applicationId: string;
  /** Approving: the code to give them */
  code?: string | null;
  /** Declining: why, for the workspace only */
  note?: string | null;
};

/**
 * Authorize, then take in an application. A workspace API key with
 * `partners:apply` (its own workspace when none is named), a trusted service,
 * or an owner or admin of the workspace. The answer never says more than
 * that it was received
 */
const submitPartnerApplication = EXPORTABLE(
  () =>
    async (input: SubmitInput, caller: Caller): Promise<boolean> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { submitPartnerApplication } = await import(
        "lib/partners/applications"
      );
      const { PartnerLedgerError } = await import("lib/partners/store");

      const own = caller.organizationIds ?? [];
      const organizationId =
        input.organizationId ??
        (caller.observer?.apiKeyId && own.length === 1 ? own[0] : null);
      if (!organizationId)
        throw new GraphQLError("Name the workspace to apply to", {
          extensions: { code: "INVALID_APPLICATION" },
        });
      assertWorkspaceAccess(caller, organizationId);
      await assertWorkspaceAdmin(caller, organizationId);

      try {
        await submitPartnerApplication(dbPool, organizationId, input);
        return true;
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
 * Authorize a review: an owner or admin of the application's workspace with
 * Partners on. Anyone else learns nothing about whether it exists. Returns
 * the workspace
 */
const authorizeReview = EXPORTABLE(
  () =>
    async (applicationId: string, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { applicationOrganization } = await import(
        "lib/partners/applications"
      );

      if (!caller.observer) assertWorkspaceAccess(caller, null);

      const organizationId = await applicationOrganization(
        dbPool,
        applicationId,
      );
      if (!organizationId) {
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError("Application not found", {
          extensions: { code: "NOT_FOUND" },
        });
      }
      assertWorkspaceAccess(caller, organizationId);
      await assertWorkspaceAdmin(caller, organizationId);
      await assertModuleEnabled(dbPool, organizationId, "partners");

      return organizationId;
    },
  [],
);

/** Approve an application, returning the partner it added or found */
const approvePartnerApplication = EXPORTABLE(
  (authorizeReview) =>
    async (
      input: ReviewInput,
      caller: Caller,
    ): Promise<{ applicationId: string; partnerId: string; code: string }> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { approvePartnerApplication } = await import(
        "lib/partners/applications"
      );
      const { PartnerLedgerError } = await import("lib/partners/store");

      const organizationId = await authorizeReview(input.applicationId, caller);

      try {
        const approved = await approvePartnerApplication(dbPool, {
          organizationId,
          applicationId: input.applicationId,
          reviewer: caller.observer?.id ?? "unknown",
          code: input.code,
        });
        return {
          applicationId: input.applicationId,
          partnerId: approved.partnerId,
          code: approved.code ?? "",
        };
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [authorizeReview],
);

/** Decline an application, returning its id */
const declinePartnerApplication = EXPORTABLE(
  (authorizeReview) =>
    async (input: ReviewInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { declinePartnerApplication } = await import(
        "lib/partners/applications"
      );
      const { PartnerLedgerError } = await import("lib/partners/store");

      const organizationId = await authorizeReview(input.applicationId, caller);

      try {
        await declinePartnerApplication(dbPool, {
          organizationId,
          applicationId: input.applicationId,
          reviewer: caller.observer?.id ?? "unknown",
          note: input.note,
        });
        return input.applicationId;
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [authorizeReview],
);

/**
 * Partners module: applications. `submitPartnerApplication` takes in a
 * "Become a partner" form from the brand's site (a workspace API key with
 * only `partners:apply`); it is validated, limited per hour and kept to one
 * open application per email, and never approved on its own.
 * `approvePartnerApplication` adds the applicant as a partner on the
 * program's terms with a code named after them, and
 * `declinePartnerApplication` closes it; neither sends anything. Owners and
 * admins review; members read applications through the generated
 * `partnerApplications`
 */
const PartnerApplicationsPlugin = makeExtendSchemaPlugin((build) => {
  const applications = build.input.pgRegistry.pgResources.partner_application;
  const partners = build.input.pgRegistry.pgResources.partner;
  if (!applications || !partners)
    throw new Error("partner_application or partner resource not found");

  return {
    typeDefs: gql`
			input SubmitPartnerApplicationInput {
				"""The workspace applied to; a workspace API key's own when omitted"""
				organizationId: String
				"""The program applied to; the workspace's program when omitted"""
				programId: UUID
				name: String!
				email: String!
				"""Where they post: profile or channel links (up to 10)"""
				channels: [String!]
				"""Their audience as they describe it, e.g. 12k on Instagram"""
				audienceSize: String
				"""Why they want to join"""
				message: String
				"""Where the application came from, e.g. matterforge.io"""
				source: String
			}

			type SubmitPartnerApplicationPayload {
				"""Always true; the application waits for review"""
				received: Boolean!
			}

			input ApprovePartnerApplicationInput {
				applicationId: UUID!
				"""The code to give them; one named after them when omitted"""
				code: String
			}

			type ApprovePartnerApplicationPayload {
				partnerApplication: PartnerApplication
				"""The partner added (or already in the program)"""
				partner: Partner
				"""Their code"""
				code: String!
			}

			input DeclinePartnerApplicationInput {
				applicationId: UUID!
				"""Why, for the workspace only (up to 1,000 characters). Never sent to them"""
				note: String
			}

			type DeclinePartnerApplicationPayload {
				partnerApplication: PartnerApplication
			}

			extend type Mutation {
				"""
				Apply to a workspace's partner program, from the brand's site. One
				open application per email: applying again while it waits updates
				it. Limited per hour. Never approved on its own.
				"""
				submitPartnerApplication(
					input: SubmitPartnerApplicationInput!
				): SubmitPartnerApplicationPayload

				"""
				Approve an application: add them as a partner on the program's
				terms with a code named after them (an Etsy program lists the code
				to create in Etsy). Sends nothing. Owners and admins, with Partners
				on.
				"""
				approvePartnerApplication(
					input: ApprovePartnerApplicationInput!
				): ApprovePartnerApplicationPayload

				"""
				Decline an application. Sends nothing. Owners and admins, with
				Partners on.
				"""
				declinePartnerApplication(
					input: DeclinePartnerApplicationInput!
				): DeclinePartnerApplicationPayload
			}
		`,
    plans: {
      Mutation: {
        submitPartnerApplication: EXPORTABLE(
          (context, object, sideEffect, submitPartnerApplication) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $received = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  submitPartnerApplication(input as SubmitInput, caller),
              );

              return object({ received: $received });
            },
          [context, object, sideEffect, submitPartnerApplication],
        ),
        approvePartnerApplication: EXPORTABLE(
          (access, approvePartnerApplication, context, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $approved = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  approvePartnerApplication(input as ReviewInput, caller),
              );

              return object({
                applicationId: access($approved, "applicationId"),
                partnerId: access($approved, "partnerId"),
                code: access($approved, "code"),
              });
            },
          [access, approvePartnerApplication, context, object, sideEffect],
        ),
        declinePartnerApplication: EXPORTABLE(
          (context, declinePartnerApplication, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  declinePartnerApplication(input as ReviewInput, caller),
              );

              return object({ applicationId: $id });
            },
          [context, declinePartnerApplication, object, sideEffect],
        ),
      },
      ApprovePartnerApplicationPayload: {
        partnerApplication: EXPORTABLE(
          (applications) => ($payload: { get: (key: string) => Step }) =>
            applications.get({ id: $payload.get("applicationId") }),
          [applications],
        ),
        partner: EXPORTABLE(
          (partners) => ($payload: { get: (key: string) => Step }) =>
            partners.get({ id: $payload.get("partnerId") }),
          [partners],
        ),
      },
      DeclinePartnerApplicationPayload: {
        partnerApplication: EXPORTABLE(
          (applications) => ($payload: { get: (key: string) => Step }) =>
            applications.get({ id: $payload.get("applicationId") }),
          [applications],
        ),
      },
    },
  };
});

export default PartnerApplicationsPlugin;
