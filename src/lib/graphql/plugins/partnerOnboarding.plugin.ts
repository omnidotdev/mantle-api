import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, lambda, object, sideEffect } from "postgraphile/grafast";

import { SIGNET_APP_URL } from "lib/config/env.config";
import { onboardingSignUrl } from "lib/signet/links";

import type { Observer } from "lib/graphql/plugins/authentication.plugin";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: Observer | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
  request?: Request;
};

type SendInput = { partnerId: string; agreement?: string | null };

/**
 * Authorize, then ask Signet to send a partner their onboarding, returning
 * the partner's id. Owners and admins of the partner's workspace with
 * Partners on, signed in as themselves (Signet sends on their behalf);
 * anyone else learns nothing about whether the partner exists
 */
const sendPartnerOnboarding = EXPORTABLE(
  () =>
    async (input: SendInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { fetchUserInfo } = await import("@omnidotdev/providers/auth");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { userinfoUrl } = await import(
        "lib/graphql/plugins/authentication.plugin"
      );
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { sendPartnerOnboarding } = await import("lib/partners/onboarding");
      const { recordOrganization } = await import("lib/partners/payouts");
      const { PartnerLedgerError } = await import("lib/partners/store");
      const { signetOwnerOf } = await import("lib/signet/owner");

      if (!caller.observer) assertWorkspaceAccess(caller, null);

      const organizationId = await recordOrganization(
        dbPool,
        "partner",
        input.partnerId,
      );
      if (!organizationId) {
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError("Partner not found", {
          extensions: { code: "NOT_FOUND" },
        });
      }
      assertWorkspaceAccess(caller, organizationId);
      await assertWorkspaceAdmin(caller, organizationId);
      await assertModuleEnabled(dbPool, organizationId, "partners");

      const owner = await signetOwnerOf(
        caller.observer,
        caller.request,
        userinfoUrl
          ? (accessToken) => fetchUserInfo(accessToken, userinfoUrl)
          : null,
      );

      try {
        await sendPartnerOnboarding(dbPool, {
          organizationId,
          partnerId: input.partnerId,
          owner,
          agreement: input.agreement,
        });

        return input.partnerId;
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

/** A partner's agreement as onboarding would send it, and the blanks left */
type AgreementDraft = { text: string; blanks: string[] } | null;

const agreementDraft = EXPORTABLE(
  () =>
    async (partner: {
      id: string;
      organizationId: string;
      observer?: Observer | null;
      request?: Request;
    }): Promise<AgreementDraft> => {
      const { fetchUserInfo } = await import("@omnidotdev/providers/auth");
      const { dbPool } = await import("lib/db/db");
      const { userinfoUrl } = await import(
        "lib/graphql/plugins/authentication.plugin"
      );
      const { agreementBlanks, fillPartnerAgreement, loadAgreementSource } =
        await import("lib/partners/agreement");
      const { signetOwnerOf } = await import("lib/signet/owner");

      const source = await loadAgreementSource(
        dbPool,
        partner.organizationId,
        partner.id,
      );
      const terms = source?.terms?.trim();
      if (!source || !terms) return null;

      // The viewer is who would send it, so they sign for the company; anyone
      // who could not send (an API key) sees the signer left blank
      const signer = await signetOwnerOf(
        partner.observer,
        partner.request,
        userinfoUrl
          ? (accessToken) => fetchUserInfo(accessToken, userinfoUrl)
          : null,
      ).catch(() => null);

      const text = fillPartnerAgreement(terms, {
        ...source.facts,
        signerName: signer ? signer.name?.trim() || signer.email : null,
      });
      return { text, blanks: agreementBlanks(text) };
    },
  [],
);

/**
 * Partners module: Send onboarding. Asks Signet (Omni e-signature) to send a
 * partner the program's agreement and a W-9 in one signing request, only
 * when an owner or admin calls it; once the partner signs, the owner who
 * sent it countersigns the agreement. Signet's events then record the
 * partner's part done and, on completion, the agreement signed and the W-9
 * on file (lib/partners/signetWebhook). The request and its outcome are on
 * the partner (`onboardingDocumentId`, `onboardingSentOn`,
 * `onboardingPartnerSignedOn`, `agreementSignedOn`, `taxFormReceivedOn`,
 * `taxFormUrl`), which only these two write. `onboardingSignUrl` is where the
 * owner countersigns in Signet
 */
const PartnerOnboardingPlugin = makeExtendSchemaPlugin((build) => {
  const partners = build.input.pgRegistry.pgResources.partner;
  if (!partners) throw new Error("partner resource not found");

  return {
    typeDefs: gql`
			input SendPartnerOnboardingInput {
				partnerId: UUID!
				"""
				The agreement to send in place of the program's. Its blanks are
				filled the same way. The program's agreement, filled in for the
				partner (see Partner.agreementDraft), when omitted
				"""
				agreement: String
			}

			type SendPartnerOnboardingPayload {
				"""The partner, with the request's document and the day it was sent"""
				partner: Partner
			}

			type PartnerAgreementDraft {
				"""
				The program's agreement filled in for the partner from the
				workspace settings, the program and the partner, exactly as Send
				onboarding sends it (Signet's own signature lines replace the
				signature blanks)
				"""
				text: String!
				"""
				Blanks with nothing to fill them, e.g. [STATE OF FORMATION]. Send
				onboarding is refused while any are left
				"""
				blanks: [String!]!
			}

			extend type Partner {
				"""
				The program's agreement as this partner would get it now. Null when
				the program has no agreement.
				"""
				agreementDraft: PartnerAgreementDraft

				"""
				Where the owner who sent onboarding countersigns the agreement in
				Signet, while it waits for their countersignature. Null otherwise.
				"""
				onboardingSignUrl: String
			}

			extend type Mutation {
				"""
				Ask Signet to email a partner the program's agreement and a W-9 to
				sign, in one signing request. Refused when the partner already
				signed, has a request out, was removed or has no email, when the
				program has no agreement, and while the agreement has a blank with
				nothing to fill it. Once they sign, the agreement is recorded
				as signed and the W-9 as on file. Owners and admins, with Partners
				on.
				"""
				sendPartnerOnboarding(
					input: SendPartnerOnboardingInput!
				): SendPartnerOnboardingPayload
			}
		`,
    plans: {
      Partner: {
        agreementDraft: EXPORTABLE(
          (agreementDraft, context, lambda, object) =>
            ($partner: { get: (key: string) => Step }) =>
              lambda(
                object({
                  id: $partner.get("id"),
                  organizationId: $partner.get("organization_id"),
                  observer: context().get("observer"),
                  request: context().get("request"),
                }) as Step<Parameters<typeof agreementDraft>[0]>,
                agreementDraft,
              ),
          [agreementDraft, context, lambda, object],
        ),
        onboardingSignUrl: EXPORTABLE(
          (SIGNET_APP_URL, lambda, object, onboardingSignUrl) =>
            ($partner: { get: (key: string) => Step }) =>
              lambda(
                object({
                  documentId: $partner.get("onboarding_document_id"),
                  partnerSignedOn: $partner.get("onboarding_partner_signed_on"),
                  agreementSignedOn: $partner.get("agreement_signed_on"),
                }) as Step<Parameters<typeof onboardingSignUrl>[1]>,
                (partner) => onboardingSignUrl(SIGNET_APP_URL, partner),
              ),
          [SIGNET_APP_URL, lambda, object, onboardingSignUrl],
        ),
      },
      Mutation: {
        sendPartnerOnboarding: EXPORTABLE(
          (context, object, sendPartnerOnboarding, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
                request: context().get("request"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  sendPartnerOnboarding(input as SendInput, caller),
              );

              return object({ partnerId: $id });
            },
          [context, object, sendPartnerOnboarding, sideEffect],
        ),
      },
      SendPartnerOnboardingPayload: {
        partner: EXPORTABLE(
          (partners) => ($payload: { get: (key: string) => Step }) =>
            partners.get({ id: $payload.get("partnerId") }),
          [partners],
        ),
      },
    },
  };
});

export default PartnerOnboardingPlugin;
