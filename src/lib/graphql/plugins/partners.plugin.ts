import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, object, sideEffect } from "postgraphile/grafast";

import type { EtsyImportResult } from "lib/partners/ledger";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: { id?: string } | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

type ImportInput = {
  organizationId: string;
  programId: string;
  files: string[];
  dryRun: boolean;
};

/**
 * Authorize, then import Etsy Orders exports into a program. Owners and
 * admins of a workspace with Partners on only. Commission events go out once
 * the import committed
 */
const importEtsyPartnerOrders = EXPORTABLE(
  () =>
    async (input: ImportInput, caller: Caller): Promise<EtsyImportResult> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { emitCommissionEvents, importEtsyOrders } = await import(
        "lib/partners/ledger"
      );
      const { PartnerLedgerError } = await import("lib/partners/store");

      assertWorkspaceAccess(caller, input.organizationId);
      await assertWorkspaceAdmin(caller, input.organizationId);
      await assertModuleEnabled(dbPool, input.organizationId, "partners");

      try {
        const { result, events } = await importEtsyOrders(dbPool, input);
        emitCommissionEvents(events);

        return result;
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
 * Partners module mutations that write the money ledger (conversions and
 * commissions), which the generated CRUD only reads. Each is for workspace
 * owners and admins with Partners on, and runs under the workspace's partner
 * ledger lock (lib/partners/store)
 */
const PartnersPlugin = makeExtendSchemaPlugin(() => ({
  typeDefs: gql`
			input ImportEtsyPartnerOrdersInput {
				organizationId: String!
				programId: UUID!
				"""Etsy Orders exports as CSV text, at most 10 MB in total"""
				files: [String!]!
				"""Report what the import would do and change nothing"""
				dryRun: Boolean!
			}

			type PartnerImportUnmatchedCode {
				code: String!
				orders: Int!
			}

			type PartnerImportReview {
				externalOrderId: String!
				partnerId: UUID!
				partnerName: String!
				"""adjusted, cancelled, refunded, self_referral or currency"""
				reason: String!
			}

			type PartnerImportPartnerTotal {
				partnerId: UUID!
				partnerName: String!
				"""New conversions, counted or held for review"""
				newCount: Int!
				"""Base of the new counted conversions"""
				newBase: BigFloat!
				"""Commission the new conversions earn"""
				newCommission: BigFloat!
			}

			type ImportEtsyPartnerOrdersPayload {
				dryRun: Boolean!
				"""Rows read across every file"""
				parsedRows: Int!
				"""Distinct orders with a coupon code"""
				codedRows: Int!
				newConversions: Int!
				updatedConversions: Int!
				unchangedConversions: Int!
				"""Orders with a partner's code from outside the partner's dates"""
				beforeStart: Int!
				"""Codes that belong to no partner, such as shop-wide promotions"""
				unmatchedCodes: [PartnerImportUnmatchedCode!]!
				"""Orders this import holds for review"""
				review: [PartnerImportReview!]!
				perPartner: [PartnerImportPartnerTotal!]!
				"""Attributed orders whose receipt matched an order synced from Etsy"""
				verifiedAgainstSync: Int!
				"""
				The program has no commission rule yet: orders are recorded but earn
				nothing until a rule is added and the orders are imported again
				"""
				missingCommissionRule: Boolean!
			}

			extend type Mutation {
				"""
				Import Etsy Orders exports into a partner program. Orders whose
				coupon code is a partner's code become conversions with pending
				commissions; doubtful ones are held for review. With dryRun, only
				reports what would change. Importing the same orders again changes
				nothing. Owners and admins, with Partners on.
				"""
				importEtsyPartnerOrders(
					input: ImportEtsyPartnerOrdersInput!
				): ImportEtsyPartnerOrdersPayload
			}
		`,
  plans: {
    Mutation: {
      importEtsyPartnerOrders: EXPORTABLE(
        (context, importEtsyPartnerOrders, object, sideEffect) =>
          (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
            const $caller = object({
              observer: context().get("observer"),
              organizationIds: context().get("organizationIds"),
              organizations: context().get("organizations"),
            }) as Step<Caller>;

            return sideEffect(
              [fieldArgs.getRaw("input"), $caller],
              ([input, caller]) =>
                importEtsyPartnerOrders(input as ImportInput, caller),
            );
          },
        [context, importEtsyPartnerOrders, object, sideEffect],
      ),
    },
  },
}));

export default PartnersPlugin;
