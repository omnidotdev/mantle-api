import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, lambda, object, sideEffect } from "postgraphile/grafast";

import type { CodeAlerts } from "lib/partners/codes";
import type { PartnerImportStatus } from "lib/partners/importStatus";
import type { EtsyImportResult } from "lib/partners/ledger";
import type { PartnerStatement } from "lib/partners/payouts";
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

type ResolveInput = {
  conversionId: string;
  decision: "COUNT" | "EXCLUDE";
  baseAmount?: string | null;
  note?: string | null;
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
 * Authorize, then record a human's decision on a conversion, returning its
 * id. Owners and admins of the conversion's workspace with Partners on only;
 * anyone else learns nothing about whether it exists
 */
const resolvePartnerConversion = EXPORTABLE(
  () =>
    async (input: ResolveInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const {
        conversionOrganization,
        emitCommissionEvents,
        resolveConversion,
      } = await import("lib/partners/ledger");
      const { PartnerLedgerError } = await import("lib/partners/store");

      if (!caller.observer) assertWorkspaceAccess(caller, null);

      const organizationId = await conversionOrganization(
        dbPool,
        input.conversionId,
      );
      if (!organizationId) {
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError("Conversion not found", {
          extensions: { code: "NOT_FOUND" },
        });
      }
      assertWorkspaceAccess(caller, organizationId);
      await assertWorkspaceAdmin(caller, organizationId);
      await assertModuleEnabled(dbPool, organizationId, "partners");

      try {
        const events = await resolveConversion(dbPool, organizationId, {
          ...input,
          decidedBy: caller.observer?.id ?? null,
        });
        emitCommissionEvents(events);

        return input.conversionId;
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

type ApproveInput = {
  organizationId: string;
  programId: string;
  asOf?: string | null;
};

/**
 * Authorize, then approve a program's commissions past their hold. Owners
 * and admins of a workspace with Partners on only. Events go out once the
 * approvals committed
 */
const approvePartnerCommissions = EXPORTABLE(
  () =>
    async (
      input: ApproveInput,
      caller: Caller,
    ): Promise<{ approvedCount: number; approvedAmount: string }> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { emitCommissionEvents } = await import("lib/partners/ledger");
      const { approveCommissions } = await import("lib/partners/payouts");
      const { PartnerLedgerError } = await import("lib/partners/store");

      assertWorkspaceAccess(caller, input.organizationId);
      await assertWorkspaceAdmin(caller, input.organizationId);
      await assertModuleEnabled(dbPool, input.organizationId, "partners");

      try {
        const { result, events } = await approveCommissions(dbPool, input);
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

type StatementsArgs = {
  organizationId: string;
  programId: string;
  asOf?: string | null;
};

/**
 * Authorize, then read every partner's statement in a program. Any member
 * of the workspace; it stays readable with Partners off, since turning a
 * module off never hides its data
 */
const readPartnerStatements = EXPORTABLE(
  () =>
    async (
      args: StatementsArgs,
      caller: Caller,
    ): Promise<PartnerStatement[]> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { partnerStatements } = await import("lib/partners/payouts");
      const { PartnerLedgerError } = await import("lib/partners/store");

      assertWorkspaceAccess(caller, args.organizationId);

      try {
        return await partnerStatements(
          dbPool,
          args.organizationId,
          args.programId,
          args.asOf,
        );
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
 * Authorize, then read a workspace's referral code alerts. Any member of the
 * workspace; readable with Partners off
 */
const readPartnerCodeAlerts = EXPORTABLE(
  () =>
    async (
      args: { organizationId: string },
      caller: Caller,
    ): Promise<CodeAlerts> => {
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { codeAlerts } = await import("lib/partners/codes");

      assertWorkspaceAccess(caller, args.organizationId);

      return codeAlerts(
        async (text, values) => (await dbPool.$client.query(text, values)).rows,
        args.organizationId,
      );
    },
  [],
);

/**
 * Authorize, then read how current a workspace's Etsy partner imports are.
 * Any member of the workspace; readable with Partners off
 */
const readPartnerImportStatus = EXPORTABLE(
  () =>
    async (
      args: { organizationId: string },
      caller: Caller,
    ): Promise<PartnerImportStatus> => {
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { partnerImportStatus } = await import("lib/partners/importStatus");

      assertWorkspaceAccess(caller, args.organizationId);

      return partnerImportStatus(
        async (text, values) => (await dbPool.$client.query(text, values)).rows,
        args.organizationId,
      );
    },
  [],
);

type RecordPayoutInput = {
  partnerId: string;
  paidOn?: string | null;
  method?: string | null;
  reference?: string | null;
  note?: string | null;
  amount?: string | null;
  disclosureChecked: boolean;
};

type VoidPayoutInput = { payoutId: string; reason?: string | null };

/**
 * The workspace of a partner, payout or commission, once the caller is shown
 * to be an owner or admin of it with Partners on. Anyone else learns nothing
 * about whether the record exists
 */
const authorizeLedgerRecord = EXPORTABLE(
  () =>
    async (
      kind: "partner" | "payout" | "commission",
      id: string,
      caller: Caller,
    ): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { recordOrganization } = await import("lib/partners/payouts");

      if (!caller.observer) assertWorkspaceAccess(caller, null);

      const organizationId = await recordOrganization(dbPool, kind, id);
      if (!organizationId) {
        assertWorkspaceAccess(caller, null);
        const label = kind[0]?.toUpperCase() + kind.slice(1);
        throw new GraphQLError(`${label} not found`, {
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

/**
 * Authorize, then record a payment to a partner, returning the payout's id.
 * Commission events go out once it committed
 */
const recordPartnerPayout = EXPORTABLE(
  (authorizeLedgerRecord) =>
    async (input: RecordPayoutInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { emitCommissionEvents } = await import("lib/partners/ledger");
      const { recordPayout } = await import("lib/partners/payouts");
      const { PartnerLedgerError } = await import("lib/partners/store");

      const organizationId = await authorizeLedgerRecord(
        "partner",
        input.partnerId,
        caller,
      );

      try {
        const { payoutId, events } = await recordPayout(
          dbPool,
          organizationId,
          { ...input, recordedBy: caller.observer?.id ?? null },
        );
        emitCommissionEvents(events);

        // The partner's statement, as the agreement promises; never fails the
        // payment, and one not sent is recorded so it can be resent
        const { sendPayoutStatement } = await import("lib/partners/notify");
        await sendPayoutStatement(dbPool, organizationId, payoutId);

        return payoutId;
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [authorizeLedgerRecord],
);

/** Authorize, then void a payout, returning its id */
const voidPartnerPayout = EXPORTABLE(
  (authorizeLedgerRecord) =>
    async (input: VoidPayoutInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { emitCommissionEvents } = await import("lib/partners/ledger");
      const { voidPayout } = await import("lib/partners/payouts");
      const { PartnerLedgerError } = await import("lib/partners/store");

      const organizationId = await authorizeLedgerRecord(
        "payout",
        input.payoutId,
        caller,
      );

      try {
        emitCommissionEvents(await voidPayout(dbPool, organizationId, input));

        return input.payoutId;
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [authorizeLedgerRecord],
);

type ReverseInput = {
  commissionId: string;
  reason: "FRAUD" | "OTHER";
  note?: string | null;
};

/** Authorize, then reverse a commission by hand, returning its id */
const reversePartnerCommission = EXPORTABLE(
  (authorizeLedgerRecord) =>
    async (input: ReverseInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { emitCommissionEvents } = await import("lib/partners/ledger");
      const { reverseCommissionByHand } = await import("lib/partners/payouts");
      const { PartnerLedgerError } = await import("lib/partners/store");

      const organizationId = await authorizeLedgerRecord(
        "commission",
        input.commissionId,
        caller,
      );

      try {
        const events = await reverseCommissionByHand(dbPool, organizationId, {
          commissionId: input.commissionId,
          reason: input.reason === "FRAUD" ? "fraud" : "other",
          note: input.note,
          decidedBy: caller.observer?.id ?? null,
        });
        emitCommissionEvents(events);

        return input.commissionId;
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [authorizeLedgerRecord],
);

type SetRuleInput = {
  organizationId: string;
  programId: string;
  partnerId?: string | null;
  rate?: string | null;
  levels?: { from: number; rate: number }[] | null;
  followDefault?: boolean | null;
  effectiveOn?: string | null;
};

/**
 * After a program's default rule changed: raise its terms version when the
 * rate it now fills differs from what a partner holding the current version
 * was sent (lib/partners/termsVersion). The rule is saved either way, and
 * onboarding and the daily jobs run the same check, so a failure here is
 * logged and caught up there
 */
const followDefaultRate = EXPORTABLE(
  () => async (input: { organizationId: string; programId: string }) => {
    const { dbPool } = await import("lib/db/db");
    const { default: describeError } = await import(
      "lib/logging/describeError"
    );
    const { followDefaultRates } = await import("lib/partners/termsVersion");

    try {
      await followDefaultRates(
        async (text, values) => (await dbPool.$client.query(text, values)).rows,
        input.organizationId,
        [input.programId],
      );
    } catch (err) {
      console.warn(
        `[partners] ${input.organizationId}: raising the terms version after a rate change failed (${describeError(err)})`,
      );
    }
  },
  [],
);

/**
 * Authorize, then set a program's default commission rule or a partner's own
 * rule from a day on, returning the new rule's id. Owners and admins with
 * Partners on. Events of re-rated commissions go out once it committed
 */
const setCommissionRule = EXPORTABLE(
  (followDefaultRate) =>
    async (input: SetRuleInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { emitCommissionEvents } = await import("lib/partners/ledger");
      const { setCommissionRule: setRule } = await import("lib/partners/rules");
      const { PartnerLedgerError } = await import("lib/partners/store");

      assertWorkspaceAccess(caller, input.organizationId);
      await assertWorkspaceAdmin(caller, input.organizationId);
      await assertModuleEnabled(dbPool, input.organizationId, "partners");

      try {
        const { ruleId, events } = await setRule(dbPool, input);
        emitCommissionEvents(events);
        if (!input.partnerId) await followDefaultRate(input);

        return ruleId;
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [followDefaultRate],
);

type CancelRuleChangeInput = {
  organizationId: string;
  programId: string;
  partnerId?: string | null;
};

/**
 * Authorize, then cancel a scope's scheduled commission rule changes,
 * returning how many were cancelled. Owners and admins with Partners on
 */
const cancelCommissionRuleChange = EXPORTABLE(
  (followDefaultRate) =>
    async (
      input: CancelRuleChangeInput,
      caller: Caller,
    ): Promise<{ cancelledCount: number }> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { emitCommissionEvents } = await import("lib/partners/ledger");
      const { cancelCommissionRuleChange: cancelChange } = await import(
        "lib/partners/rules"
      );
      const { PartnerLedgerError } = await import("lib/partners/store");

      assertWorkspaceAccess(caller, input.organizationId);
      await assertWorkspaceAdmin(caller, input.organizationId);
      await assertModuleEnabled(dbPool, input.organizationId, "partners");

      try {
        const { cancelledCount, events } = await cancelChange(dbPool, input);
        emitCommissionEvents(events);
        if (!input.partnerId) await followDefaultRate(input);

        return { cancelledCount };
      } catch (err) {
        if (err instanceof PartnerLedgerError)
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        throw err;
      }
    },
  [followDefaultRate],
);

/**
 * Authorize, then send a payment's statement to the partner again, returning
 * the payout's id. Refused with the reason when it cannot be sent
 */
const resendPartnerStatement = EXPORTABLE(
  (authorizeLedgerRecord) =>
    async (input: { payoutId: string }, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { sendPayoutStatement } = await import("lib/partners/notify");

      const organizationId = await authorizeLedgerRecord(
        "payout",
        input.payoutId,
        caller,
      );

      // Why a statement was not sent, for the owner
      const STATEMENT_NOT_SENT = {
        voided: "This payment was voided, so it has no statement",
        unsigned:
          "Record when they signed the partner agreement before sending them anything",
        no_email: "Add an email to this partner's contact, then send it again",
        no_sender:
          "Partner emails need Herald connected and the workspace email on a domain verified in Herald",
        failed: "The statement could not be sent. Try again in a few minutes",
      } as const;

      const outcome = await sendPayoutStatement(
        dbPool,
        organizationId,
        input.payoutId,
      );
      if (outcome !== "sent")
        throw new GraphQLError(STATEMENT_NOT_SENT[outcome], {
          extensions: { code: "STATEMENT_NOT_SENT" },
        });

      return input.payoutId;
    },
  [authorizeLedgerRecord],
);

/**
 * Partners module mutations that write the money ledger (conversions,
 * commissions and payouts), which the generated CRUD only reads, and the
 * partner statements read from it. Each mutation is for workspace owners and
 * admins with Partners on, and runs under the workspace's partner ledger lock
 * (lib/partners/store). Statements are for any member
 */
const PartnersPlugin = makeExtendSchemaPlugin((build) => {
  const conversions = build.input.pgRegistry.pgResources.conversion;
  if (!conversions) throw new Error("conversion resource not found");
  const payouts = build.input.pgRegistry.pgResources.payout;
  if (!payouts) throw new Error("payout resource not found");
  const commissions = build.input.pgRegistry.pgResources.commission;
  if (!commissions) throw new Error("commission resource not found");
  const rules = build.input.pgRegistry.pgResources.commission_rule;
  if (!rules) throw new Error("commission_rule resource not found");

  return {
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

			type PartnerCodeUsedAfterEnd {
				code: String!
				partnerId: UUID!
				partnerName: String!
				orders: Int!
				"""The latest such order's sale date"""
				latestOn: Date!
			}

			type PartnerCouponToCreate {
				referralCodeId: UUID!
				code: String!
				"""Where to create it: etsy or halo"""
				channel: String!
				partnerId: UUID!
				partnerName: String!
			}

			type PartnerCouponToTurnOff {
				referralCodeId: UUID!
				code: String!
				"""Where to turn it off: etsy or halo"""
				channel: String!
				partnerId: UUID!
				partnerName: String!
				"""code_off, partner_paused, partner_removed or partner_ended"""
				reason: String!
			}

			type PartnerCodeLateUse {
				referralCodeId: UUID!
				code: String!
				"""Where to turn it off: etsy or halo"""
				channel: String!
				partnerId: UUID!
				partnerName: String!
				orders: Int!
				"""The latest such order's sale date"""
				latestOn: Date!
			}

			type PartnerCodeAlerts {
				"""
				Codes Mantle made for an Etsy or Halo program (approving an
				application) not confirmed live there yet. Create the coupon in
				Etsy (or the discount code in Halo), then clear the code's
				etsyCouponPending
				"""
				couponsToCreate: [PartnerCouponToCreate!]!
				"""
				Etsy coupons and Halo discount codes whose code stopped earning
				(switched off, or its partner paused, removed or past their end
				date), until the owner confirms it off by setting the code's
				etsyCouponOffAt. A referral link's code is never listed: it stops
				earning in Mantle itself
				"""
				couponsToTurnOff: [PartnerCouponToTurnOff!]!
				"""
				Codes orders used after they stopped earning, until the coupon is
				confirmed off (and again if orders use it after that)
				"""
				codesUsedAfterEnd: [PartnerCodeLateUse!]!
			}

			type PartnerImportStatus {
				"""When Etsy orders were last imported into any program; null when never"""
				lastImportAt: Datetime
				"""The latest sale date an imported export covered; null when never"""
				lastImportedOrderOn: Date
				"""
				Orders synced from Etsy with a coupon discount since that date (or
				ever, before the first import), not cancelled and not credited yet.
				Etsy does not say which code, so some may be shop-wide promotions
				"""
				unimportedCouponOrders: Int!
			}

			type PartnerImportReview {
				externalOrderId: String!
				partnerId: UUID!
				partnerName: String!
				"""adjusted, refunded, self_referral, currency or partner_paused"""
				reason: String!
			}

			type PartnerImportPartnerTotal {
				partnerId: UUID!
				partnerName: String!
				"""New conversions, counted, held for review, or refunded"""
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
				"""Orders with a partner's code from before the partner's start date"""
				beforeStart: Int!
				"""
				Codes used after they stopped earning (switched off, or after their
				partner's end date): not credited, so turn the Etsy coupon off
				"""
				usedAfterEnd: [PartnerCodeUsedAfterEnd!]!
				"""Orders already attributed in another program, left alone"""
				otherProgramOrders: Int!
				"""Orders Etsy shows fully refunded or cancelled: recorded, never counted"""
				refundedConversions: Int!
				"""Partly refunded orders counted on their reduced item total"""
				reducedConversions: Int!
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

			enum PartnerConversionDecision {
				COUNT
				EXCLUDE
			}

			input ResolvePartnerConversionInput {
				conversionId: UUID!
				decision: PartnerConversionDecision!
				"""
				Corrected base for COUNT, required for an order in another currency
				and for one held after a partial refund (the base left after it)
				"""
				baseAmount: BigFloat
				note: String
			}

			type ResolvePartnerConversionPayload {
				"""The conversion after the decision"""
				conversion: Conversion
			}

			input ApprovePartnerCommissionsInput {
				organizationId: String!
				programId: UUID!
				"""
				Approve what is past its hold on this day; the workspace's today, in
				its time zone, when omitted
				"""
				asOf: Date
			}

			type ApprovePartnerCommissionsPayload {
				"""Commissions this run approved"""
				approvedCount: Int!
				"""Their total"""
				approvedAmount: BigFloat!
			}

			type PartnerStatement {
				partnerId: UUID!
				partnerName: String!
				"""Every counted sale"""
				lifetimeSales: BigFloat!
				"""The highest approved sales reached, which sets the partner's level"""
				levelSales: BigFloat!
				"""The rate the partner's next order earns, as a fraction"""
				currentRate: BigFloat!
				"""Approved and paid commissions"""
				earned: BigFloat!
				"""Payouts, not counting voided ones"""
				paid: BigFloat!
				"""
				Earned less paid; negative when a paid commission was reversed, which
				the next payout nets. Never negative for a removed partner (see
				writtenOff)
				"""
				owed: BigFloat!
				"""
				Paid commissions reversed later (refunds, fraud), already taken out
				of earned; each nets against the next payout
				"""
				clawedBack: BigFloat!
				"""A removed partner's negative balance, written off rather than asked back"""
				writtenOff: BigFloat!
				"""
				Owed reaches the program's minimum payout, or this is an ended
				partner's final payment
				"""
				payNow: Boolean!
				"""
				The partner ended (removed, or past their end date) and nothing of
				theirs is on hold or in review: what is owed is their final payment,
				paid even below the minimum
				"""
				finalPayment: Boolean!
				pendingCount: Int!
				pendingAmount: BigFloat!
				"""Pending commissions past their hold, waiting to be approved"""
				dueCount: Int!
				"""Conversions held for review"""
				reviewCount: Int!
				"""Counted conversions"""
				conversionCount: Int!
			}

			input RecordPartnerPayoutInput {
				partnerId: UUID!
				"""
				The day it was paid; the workspace's today, in its time zone, when
				omitted
				"""
				paidOn: Date
				"""How it was paid; the partner's payout method when omitted"""
				method: String
				"""The payment's reference, e.g. a transaction id"""
				reference: String
				note: String
				"""
				The amount paid; the whole amount owed when omitted, which must
				reach the program's minimum payout unless it is an ended partner's
				final payment
				"""
				amount: BigFloat
				"""Their recent posts say they earn from their code"""
				disclosureChecked: Boolean!
			}

			type RecordPartnerPayoutPayload {
				payout: Payout
			}

			input VoidPartnerPayoutInput {
				payoutId: UUID!
				reason: String
			}

			type VoidPartnerPayoutPayload {
				payout: Payout
			}

			enum PartnerCommissionReversalReason {
				FRAUD
				OTHER
			}

			input ReversePartnerCommissionInput {
				commissionId: UUID!
				reason: PartnerCommissionReversalReason!
				note: String
			}

			type ReversePartnerCommissionPayload {
				"""The commission after the reversal"""
				commission: Commission
			}

			"""A commission level: its rate applies once approved sales reach from"""
			input CommissionLevelInput {
				"""Approved sales in dollars, the first level at 0"""
				from: BigFloat!
				"""Rate as a fraction, e.g. 0.15 for 15%"""
				rate: BigFloat!
			}

			input SetCommissionRuleInput {
				organizationId: String!
				programId: UUID!
				"""A partner's own rule; the program's default when omitted"""
				partnerId: UUID
				"""Fixed rate as a fraction, e.g. 0.15 for 15%"""
				rate: BigFloat
				"""Rates by approved sales, the first level at 0"""
				levels: [CommissionLevelInput!]
				"""A partner's rule only: back to the program's default"""
				followDefault: Boolean
				"""
				First sale date the rule applies to. Today (the workspace's, in its
				time zone) for a first rule, else 30 days from today, the notice the
				partner agreement gives
				"""
				effectiveOn: Date
			}

			type SetCommissionRulePayload {
				commissionRule: CommissionRule
			}

			input CancelCommissionRuleChangeInput {
				organizationId: String!
				programId: UUID!
				"""A partner's own rule; the program's default when omitted"""
				partnerId: UUID
			}

			type CancelCommissionRuleChangePayload {
				cancelledCount: Int!
			}

			input ResendPartnerStatementInput {
				payoutId: UUID!
			}

			type ResendPartnerStatementPayload {
				payout: Payout
			}

			extend type Query {
				"""
				What each partner in a program earned, was paid and is owed, as of a
				day (the workspace's today, in its time zone, when omitted). Any
				member of the workspace.
				"""
				partnerStatements(
					organizationId: String!
					programId: UUID!
					asOf: Date
				): [PartnerStatement!]!

				"""
				Etsy coupons to turn off and codes used after they stopped earning.
				Any member of the workspace.
				"""
				partnerCodeAlerts(organizationId: String!): PartnerCodeAlerts!

				"""
				When Etsy orders were last imported, and how many coupon orders Etsy
				has synced since. Any member of the workspace.
				"""
				partnerImportStatus(organizationId: String!): PartnerImportStatus!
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

				"""
				Count or exclude a conversion, usually one held for review. Counting
				may correct its base. Excluding reverses its commission. Deciding
				the same way again changes nothing. Owners and admins, with Partners
				on.
				"""
				resolvePartnerConversion(
					input: ResolvePartnerConversionInput!
				): ResolvePartnerConversionPayload

				"""
				Approve every pending commission in a program whose hold has ended,
				in sale order: each earns the level its partner reached by the
				sales approved before it, and keeps that rate from then on.
				Approving again approves nothing new. Owners and admins, with
				Partners on.
				"""
				approvePartnerCommissions(
					input: ApprovePartnerCommissionsInput!
				): ApprovePartnerCommissionsPayload

				"""
				Record a payment made to a partner outside Mantle. Needs their
				partner agreement signed, their tax form received and their
				disclosure checked. Emails them a statement of the orders it covers
				through the workspace's Herald. Pays the whole amount
				owed unless an amount is given, and marks their oldest approved
				commissions paid while they fit. Owners and admins, with Partners
				on.
				"""
				recordPartnerPayout(
					input: RecordPartnerPayoutInput!
				): RecordPartnerPayoutPayload

				"""
				Void a payout recorded by mistake: its commissions return to
				approved. Voiding again changes nothing. Owners and admins, with
				Partners on.
				"""
				voidPartnerPayout(input: VoidPartnerPayoutInput!): VoidPartnerPayoutPayload

				"""
				Reverse a commission by hand (fraud or another reason); its sale
				stops counting. A paid one lowers what is owed, and the next payout
				nets it. Reversing again changes nothing. Owners and admins, with
				Partners on.
				"""
				reversePartnerCommission(
					input: ReversePartnerCommissionInput!
				): ReversePartnerCommissionPayload

				"""
				Set a program's default commission rule or a partner's own rule from
				a day on. Rules are never changed in place: sales before that day
				keep the terms they were made under. The day may be any later day,
				or today or earlier only while no sale it would cover exists.
				Replaces any change still scheduled for the same rule. Owners and
				admins, with Partners on.
				"""
				setCommissionRule(
					input: SetCommissionRuleInput!
				): SetCommissionRulePayload

				"""
				Cancel the changes still scheduled for a program's default rule or a
				partner's own rule. Cancelling again changes nothing. Owners and
				admins, with Partners on.
				"""
				cancelCommissionRuleChange(
					input: CancelCommissionRuleChangeInput!
				): CancelCommissionRuleChangePayload

				"""
				Send a payment's statement to the partner again, such as one that
				was not sent when the payment was recorded. Owners and admins, with
				Partners on.
				"""
				resendPartnerStatement(
					input: ResendPartnerStatementInput!
				): ResendPartnerStatementPayload
			}
		`,
    plans: {
      Query: {
        partnerStatements: EXPORTABLE(
          (context, lambda, object, readPartnerStatements) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $args = object({
                organizationId: fieldArgs.getRaw("organizationId"),
                programId: fieldArgs.getRaw("programId"),
                asOf: fieldArgs.getRaw("asOf"),
              }) as Step<StatementsArgs>;

              return lambda([$args, $caller], ([args, caller]) =>
                readPartnerStatements(args, caller),
              );
            },
          [context, lambda, object, readPartnerStatements],
        ),
        partnerCodeAlerts: EXPORTABLE(
          (context, lambda, object, readPartnerCodeAlerts) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $args = object({
                organizationId: fieldArgs.getRaw("organizationId"),
              }) as Step<{ organizationId: string }>;

              return lambda([$args, $caller], ([args, caller]) =>
                readPartnerCodeAlerts(args, caller),
              );
            },
          [context, lambda, object, readPartnerCodeAlerts],
        ),
        partnerImportStatus: EXPORTABLE(
          (context, lambda, object, readPartnerImportStatus) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $args = object({
                organizationId: fieldArgs.getRaw("organizationId"),
              }) as Step<{ organizationId: string }>;

              return lambda([$args, $caller], ([args, caller]) =>
                readPartnerImportStatus(args, caller),
              );
            },
          [context, lambda, object, readPartnerImportStatus],
        ),
      },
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
        resolvePartnerConversion: EXPORTABLE(
          (context, object, resolvePartnerConversion, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  resolvePartnerConversion(input as ResolveInput, caller),
              );

              return object({ conversionId: $id });
            },
          [context, object, resolvePartnerConversion, sideEffect],
        ),
        approvePartnerCommissions: EXPORTABLE(
          (approvePartnerCommissions, context, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;

              return sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  approvePartnerCommissions(input as ApproveInput, caller),
              );
            },
          [approvePartnerCommissions, context, object, sideEffect],
        ),
        recordPartnerPayout: EXPORTABLE(
          (context, object, recordPartnerPayout, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  recordPartnerPayout(input as RecordPayoutInput, caller),
              );

              return object({ payoutId: $id });
            },
          [context, object, recordPartnerPayout, sideEffect],
        ),
        voidPartnerPayout: EXPORTABLE(
          (context, object, sideEffect, voidPartnerPayout) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  voidPartnerPayout(input as VoidPayoutInput, caller),
              );

              return object({ payoutId: $id });
            },
          [context, object, sideEffect, voidPartnerPayout],
        ),
        reversePartnerCommission: EXPORTABLE(
          (context, object, reversePartnerCommission, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  reversePartnerCommission(input as ReverseInput, caller),
              );

              return object({ commissionId: $id });
            },
          [context, object, reversePartnerCommission, sideEffect],
        ),
        setCommissionRule: EXPORTABLE(
          (context, object, setCommissionRule, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  setCommissionRule(input as SetRuleInput, caller),
              );

              return object({ ruleId: $id });
            },
          [context, object, setCommissionRule, sideEffect],
        ),
        cancelCommissionRuleChange: EXPORTABLE(
          (cancelCommissionRuleChange, context, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;

              return sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  cancelCommissionRuleChange(
                    input as CancelRuleChangeInput,
                    caller,
                  ),
              );
            },
          [cancelCommissionRuleChange, context, object, sideEffect],
        ),
        resendPartnerStatement: EXPORTABLE(
          (context, object, resendPartnerStatement, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  resendPartnerStatement(input as { payoutId: string }, caller),
              );

              return object({ payoutId: $id });
            },
          [context, object, resendPartnerStatement, sideEffect],
        ),
      },
      SetCommissionRulePayload: {
        commissionRule: EXPORTABLE(
          (rules) => ($payload: { get: (key: string) => Step }) =>
            rules.get({ id: $payload.get("ruleId") }),
          [rules],
        ),
      },
      ResendPartnerStatementPayload: {
        payout: EXPORTABLE(
          (payouts) => ($payload: { get: (key: string) => Step }) =>
            payouts.get({ id: $payload.get("payoutId") }),
          [payouts],
        ),
      },
      ReversePartnerCommissionPayload: {
        commission: EXPORTABLE(
          (commissions) => ($payload: { get: (key: string) => Step }) =>
            commissions.get({ id: $payload.get("commissionId") }),
          [commissions],
        ),
      },
      RecordPartnerPayoutPayload: {
        payout: EXPORTABLE(
          (payouts) => ($payload: { get: (key: string) => Step }) =>
            payouts.get({ id: $payload.get("payoutId") }),
          [payouts],
        ),
      },
      VoidPartnerPayoutPayload: {
        payout: EXPORTABLE(
          (payouts) => ($payload: { get: (key: string) => Step }) =>
            payouts.get({ id: $payload.get("payoutId") }),
          [payouts],
        ),
      },
      ResolvePartnerConversionPayload: {
        conversion: EXPORTABLE(
          (conversions) => ($payload: { get: (key: string) => Step }) =>
            conversions.get({ id: $payload.get("conversionId") }),
          [conversions],
        ),
      },
    },
  };
});

export default PartnersPlugin;
