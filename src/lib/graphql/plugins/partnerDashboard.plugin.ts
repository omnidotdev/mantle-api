import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { access, context, object, sideEffect } from "postgraphile/grafast";

import type { Observer } from "lib/graphql/plugins/authentication.plugin";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: Observer | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

/** Check the caller may act in a record's workspace, with Partners on */
const authorize = EXPORTABLE(
  () =>
    async (
      organizationId: string | null,
      caller: Caller,
      admin: boolean,
    ): Promise<void> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");

      assertWorkspaceAccess(caller, organizationId);
      if (!organizationId)
        throw new GraphQLError("Not found", {
          extensions: { code: "NOT_FOUND" },
        });
      if (admin) await assertWorkspaceAdmin(caller, organizationId);
      await assertModuleEnabled(dbPool, organizationId, "partners");
    },
  [],
);

/** Authorize, then approve or decline a partner's code request */
const review = EXPORTABLE(
  (authorize) =>
    async (requestId: string, approve: boolean, caller: Caller) => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { codeRequestOrganization, reviewCodeRequest } = await import(
        "lib/partners/codeRequests"
      );
      const { PartnerLedgerError } = await import("lib/partners/store");

      await authorize(
        await codeRequestOrganization(dbPool, requestId),
        caller,
        true,
      );
      try {
        return await reviewCodeRequest(dbPool, {
          requestId,
          approve,
          reviewerId: caller.observer?.id ?? null,
        });
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [authorize],
);

/** Authorize, then a partner's guide as it stands now */
const partnerGuide = EXPORTABLE(
  (authorize) => async (partnerId: string, caller: Caller) => {
    const { sql } = await import("drizzle-orm");
    const { dbPool } = await import("lib/db/db");
    const { buildGuide, loadGuideFacts } = await import("lib/partners/guide");
    const { guidePdf } = await import("lib/partners/guidePdf");
    const { portalUrlOf } = await import("lib/partners/portalRoutes");

    const [row] = (
      await dbPool.execute(
        sql`SELECT organization_id, program_id FROM partner WHERE id = ${partnerId}`,
      )
    ).rows as { organization_id: string; program_id: string }[];
    await authorize(row?.organization_id ?? null, caller, false);

    const facts = await loadGuideFacts(dbPool, partnerId);
    if (!facts || !row) return null;
    const dashboardUrl = portalUrlOf(row.program_id);

    return {
      dashboardUrl,
      pdfBase64: Buffer.from(
        await guidePdf(buildGuide(facts, dashboardUrl), facts),
      ).toString("base64"),
    };
  },
  [authorize],
);

/**
 * Partners module: the partner dashboard as the workspace manages it. A
 * partner's guide PDF, made from their live code and terms, and the review of
 * the code changes partners ask for on their dashboard
 */
const PartnerDashboardPlugin = makeExtendSchemaPlugin(() => ({
  typeDefs: gql`
    type PartnerGuide {
      """The address the partner signs in at, when the program has one"""
      dashboardUrl: String
      """The guide as a PDF, base64"""
      pdfBase64: String!
    }

    input ReviewPartnerCodeRequestInput {
      requestId: UUID!
      """True gives them the code, false declines it"""
      approve: Boolean!
    }

    type ReviewPartnerCodeRequestPayload {
      partnerId: UUID!
      code: String!
      """The code still has to be created in Etsy or Halo and marked live"""
      pending: Boolean!
    }

    extend type Query {
      """A partner's guide, from their live code and the program's settings"""
      partnerGuide(partnerId: UUID!): PartnerGuide
    }

    extend type Mutation {
      """
      Approve or decline a code a partner asked for. Approving adds it beside
      the code they have, which keeps working. Sends nothing. Owners and
      admins, with Partners on.
      """
      reviewPartnerCodeRequest(
        input: ReviewPartnerCodeRequestInput!
      ): ReviewPartnerCodeRequestPayload
    }
  `,
  plans: {
    Query: {
      partnerGuide: EXPORTABLE(
        (context, object, partnerGuide, sideEffect) =>
          (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
            const $caller = object({
              observer: context().get("observer"),
              organizationIds: context().get("organizationIds"),
              organizations: context().get("organizations"),
            }) as Step<Caller>;

            return sideEffect(
              [fieldArgs.getRaw("partnerId"), $caller],
              ([partnerId, caller]) =>
                partnerGuide(partnerId as string, caller),
            );
          },
        [context, object, partnerGuide, sideEffect],
      ),
    },
    PartnerGuide: {
      dashboardUrl: EXPORTABLE(
        (access) => ($guide: Step) => access($guide, "dashboardUrl"),
        [access],
      ),
      pdfBase64: EXPORTABLE(
        (access) => ($guide: Step) => access($guide, "pdfBase64"),
        [access],
      ),
    },
    Mutation: {
      reviewPartnerCodeRequest: EXPORTABLE(
        (access, context, object, review, sideEffect) =>
          (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
            const $caller = object({
              observer: context().get("observer"),
              organizationIds: context().get("organizationIds"),
              organizations: context().get("organizations"),
            }) as Step<Caller>;
            const $reviewed = sideEffect(
              [fieldArgs.getRaw("input"), $caller],
              ([input, caller]) => {
                const { requestId, approve } = input as {
                  requestId: string;
                  approve: boolean;
                };
                return review(requestId, approve, caller);
              },
            );

            return object({
              partnerId: access($reviewed, "partnerId"),
              code: access($reviewed, "code"),
              pending: access($reviewed, "pending"),
            });
          },
        [access, context, object, review, sideEffect],
      ),
    },
  },
}));

export default PartnerDashboardPlugin;
