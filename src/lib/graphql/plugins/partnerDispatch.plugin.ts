import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import {
  access,
  constant,
  context,
  object,
  sideEffect,
} from "postgraphile/grafast";

import {
  DEFAULT_WELCOME_MESSAGE,
  DEFAULT_WELCOME_SUBJECT,
  WELCOME_BLANKS,
} from "lib/partners/emails";

import type { Observer } from "lib/graphql/plugins/authentication.plugin";
import type { DispatchResult } from "lib/partners/dispatch";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: Observer | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
  request?: Request;
};

type DispatchInput = { partnerId: string; code?: string | null };

type ConfirmInput = { referralCodeId: string; dispatch?: boolean | null };

type Outcome = {
  partnerId: string;
  referralCodeId?: string;
  dispatch: DispatchResult | null;
};

/**
 * Check the caller is an owner or admin of `organizationId` with Partners on,
 * after its row was looked up (null: not found, which only a member of no
 * workspace or a stranger is told as forbidden)
 */
const authorize = EXPORTABLE(
  () =>
    async (
      organizationId: string | null,
      caller: Caller,
      notFound: string,
    ): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");

      if (!caller.observer) assertWorkspaceAccess(caller, null);
      if (!organizationId) {
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError(notFound, {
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

/** The signed-in owner, as Signet and the welcome's sign-off name them */
const ownerOf = EXPORTABLE(
  () => async (caller: Caller) => {
    const { fetchUserInfo } = await import("@omnidotdev/providers/auth");
    const { userinfoUrl } = await import(
      "lib/graphql/plugins/authentication.plugin"
    );
    const { signetOwnerOf } = await import("lib/signet/owner");

    return signetOwnerOf(
      caller.observer,
      caller.request,
      userinfoUrl
        ? (accessToken) => fetchUserInfo(accessToken, userinfoUrl)
        : null,
    );
  },
  [],
);

/** A partner error as the GraphQL error the app shows */
const asGraphqlError = EXPORTABLE(
  () =>
    async (err: unknown): Promise<never> => {
      const { GraphQLError } = await import("graphql");
      const { PartnerLedgerError } = await import("lib/partners/store");

      if (err instanceof PartnerLedgerError)
        throw new GraphQLError(err.message, {
          extensions: { code: err.code },
        });
      throw err;
    },
  [],
);

/** Authorize, then dispatch a partner */
const dispatchPartner = EXPORTABLE(
  (asGraphqlError, authorize, ownerOf) =>
    async (input: DispatchInput, caller: Caller): Promise<Outcome> => {
      const { dbPool } = await import("lib/db/db");
      const { recordOrganization } = await import("lib/partners/payouts");
      const { dispatchPartner } = await import("lib/partners/dispatch");

      const organizationId = await authorize(
        await recordOrganization(dbPool, "partner", input.partnerId),
        caller,
        "Partner not found",
      );
      const owner = await ownerOf(caller);

      try {
        const dispatch = await dispatchPartner(dbPool, {
          organizationId,
          partnerId: input.partnerId,
          owner,
          code: input.code,
        });
        return { partnerId: input.partnerId, dispatch };
      } catch (err) {
        return asGraphqlError(err);
      }
    },
  [asGraphqlError, authorize, ownerOf],
);

/** Authorize, then confirm an Etsy coupon live (and send a held dispatch) */
const confirmEtsyCoupon = EXPORTABLE(
  (asGraphqlError, authorize, ownerOf) =>
    async (input: ConfirmInput, caller: Caller): Promise<Outcome> => {
      const { sql } = await import("drizzle-orm");
      const { dbPool } = await import("lib/db/db");
      const { confirmEtsyCoupon } = await import("lib/partners/dispatch");

      const [row] = (
        await dbPool.execute(
          sql`SELECT organization_id FROM referral_code WHERE id = ${input.referralCodeId}`,
        )
      ).rows as Array<{ organization_id: string }>;
      const organizationId = await authorize(
        row?.organization_id ?? null,
        caller,
        "Code not found",
      );
      const owner = input.dispatch ? await ownerOf(caller) : null;

      try {
        const confirmed = await confirmEtsyCoupon(dbPool, {
          organizationId,
          referralCodeId: input.referralCodeId,
          dispatch: Boolean(input.dispatch),
          owner,
        });
        return {
          partnerId: confirmed.partnerId,
          referralCodeId: input.referralCodeId,
          dispatch: confirmed.dispatched,
        };
      } catch (err) {
        return asGraphqlError(err);
      }
    },
  [asGraphqlError, authorize, ownerOf],
);

/**
 * Partners module: dispatch. `dispatchPartner` is the owner's one click that
 * brings a partner in: a code named after them when they have none, their
 * Signet onboarding (agreement and W-9, countersigned by the owner), and
 * their welcome email (code and link) from the program's partner sender
 * through Herald. On an Etsy program a new code waits for the owner to
 * create it in Etsy, and the dispatch is held (nothing sent) until
 * `confirmEtsyCoupon` marks it live and, when asked, sends it. Owners and
 * admins, signed in as themselves, with Partners on. Nothing here runs on
 * its own
 */
const PartnerDispatchPlugin = makeExtendSchemaPlugin((build) => {
  const partners = build.input.pgRegistry.pgResources.partner;
  const codes = build.input.pgRegistry.pgResources.referral_code;
  if (!partners || !codes)
    throw new Error("partner or referral_code resource not found");

  return {
    typeDefs: gql`
			type PartnerDispatch {
				"""sent, or held until their Etsy code is confirmed live"""
				status: String!
				"""Their code"""
				code: String!
				"""The welcome email went out in this request"""
				welcomeSent: Boolean!
				"""The Signet onboarding went out in this request"""
				onboardingSent: Boolean!
			}

			input DispatchPartnerInput {
				partnerId: UUID!
				"""The code to give them when they have none; one named after them when omitted"""
				code: String
			}

			type DispatchPartnerPayload {
				partner: Partner
				dispatch: PartnerDispatch
			}

			input ConfirmEtsyCouponInput {
				referralCodeId: UUID!
				"""
				Also send the partner's held dispatch (welcome and onboarding), if
				one is waiting on this code
				"""
				dispatch: Boolean
			}

			type ConfirmEtsyCouponPayload {
				referralCode: ReferralCode
				partner: Partner
				"""The held dispatch sent with it; null when none was sent"""
				dispatch: PartnerDispatch
			}

			type PartnerWelcomeTemplate {
				subject: String!
				message: String!
				"""The blanks a welcome may hold, e.g. [NAME], [CODE], [LINK]"""
				blanks: [String!]!
			}

			extend type Query {
				"""
				Mantle's welcome email, used by a program with none of its own, and
				the blanks a program's welcome may hold
				"""
				defaultPartnerWelcome: PartnerWelcomeTemplate!
			}

			extend type Mutation {
				"""
				Dispatch a partner: give them a code named after them when they
				have none, send their Signet onboarding (agreement and W-9, which
				you then countersign) and their welcome email (code and link) from
				the program's partner sender. On an Etsy program a new code must be
				created in Etsy first: the dispatch is held, sending nothing, until
				confirmEtsyCoupon. Owners and admins, signed in, with Partners on.
				"""
				dispatchPartner(input: DispatchPartnerInput!): DispatchPartnerPayload

				"""
				Confirm a code's Etsy coupon exists in Etsy, and optionally send its
				partner's held dispatch. Owners and admins, with Partners on.
				"""
				confirmEtsyCoupon(
					input: ConfirmEtsyCouponInput!
				): ConfirmEtsyCouponPayload
			}
		`,
    plans: {
      Query: {
        defaultPartnerWelcome: EXPORTABLE(
          (
            DEFAULT_WELCOME_MESSAGE,
            DEFAULT_WELCOME_SUBJECT,
            WELCOME_BLANKS,
            constant,
          ) =>
            () =>
              constant({
                subject: DEFAULT_WELCOME_SUBJECT,
                message: DEFAULT_WELCOME_MESSAGE,
                blanks: [...WELCOME_BLANKS],
              }),
          [
            DEFAULT_WELCOME_MESSAGE,
            DEFAULT_WELCOME_SUBJECT,
            WELCOME_BLANKS,
            constant,
          ],
        ),
      },
      Mutation: {
        dispatchPartner: EXPORTABLE(
          (access, context, dispatchPartner, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
                request: context().get("request"),
              }) as Step<Caller>;
              const $outcome = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  dispatchPartner(input as DispatchInput, caller),
              );

              return object({
                partnerId: access($outcome, "partnerId"),
                dispatch: access($outcome, "dispatch"),
              });
            },
          [access, context, dispatchPartner, object, sideEffect],
        ),
        confirmEtsyCoupon: EXPORTABLE(
          (access, confirmEtsyCoupon, context, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
                request: context().get("request"),
              }) as Step<Caller>;
              const $outcome = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  confirmEtsyCoupon(input as ConfirmInput, caller),
              );

              return object({
                partnerId: access($outcome, "partnerId"),
                referralCodeId: access($outcome, "referralCodeId"),
                dispatch: access($outcome, "dispatch"),
              });
            },
          [access, confirmEtsyCoupon, context, object, sideEffect],
        ),
      },
      DispatchPartnerPayload: {
        partner: EXPORTABLE(
          (partners) => ($payload: { get: (key: string) => Step }) =>
            partners.get({ id: $payload.get("partnerId") }),
          [partners],
        ),
      },
      ConfirmEtsyCouponPayload: {
        partner: EXPORTABLE(
          (partners) => ($payload: { get: (key: string) => Step }) =>
            partners.get({ id: $payload.get("partnerId") }),
          [partners],
        ),
        referralCode: EXPORTABLE(
          (codes) => ($payload: { get: (key: string) => Step }) =>
            codes.get({ id: $payload.get("referralCodeId") }),
          [codes],
        ),
      },
    },
  };
});

export default PartnerDispatchPlugin;
