import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, lambda, object, sideEffect } from "postgraphile/grafast";

import type { CreatedApiKey } from "lib/apiKeys";
import type { PartnerFeed } from "lib/partners/feed";
import type { Step } from "postgraphile/grafast";

type Caller = {
  observer?: { id?: string; apiKeyId?: string } | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

/**
 * Authorize, then read a partner's product feed. A partner's site key reads
 * its own partner's feed (empty while the feed is off) and names no partner,
 * or only its own. A member of the partner's workspace, or a trusted service,
 * names the partner and reads the preview: what the picks resolve to, with
 * why the feed is off when it is. Anyone else learns nothing about whether
 * the partner exists
 */
const readPartnerFeed = EXPORTABLE(
  () =>
    async (
      args: { partnerId?: string | null },
      caller: Caller,
    ): Promise<PartnerFeed> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { partnerFeed } = await import("lib/partners/feed");

      const query = async (text: string, values: unknown[]) =>
        (await dbPool.$client.query(text, values)).rows;
      const notFound = () =>
        new GraphQLError("Partner not found", {
          extensions: { code: "NOT_FOUND" },
        });

      const apiKeyId = caller.observer?.apiKeyId;
      if (apiKeyId) {
        const [key] = await query(
          `SELECT k.partner_id
             FROM api_key k
             JOIN partner p
               ON p.id = k.partner_id AND p.organization_id = k.organization_id
            WHERE k.id = $1 AND k.revoked_at IS NULL`,
          [apiKeyId],
        );
        const partnerId = key?.partner_id as string | undefined;
        if (!partnerId || (args.partnerId && args.partnerId !== partnerId))
          throw notFound();

        return (
          (await partnerFeed(query, partnerId, { preview: false })) ?? {
            live: false,
            offReason: null,
            items: [],
          }
        );
      }

      const [partner] = args.partnerId
        ? await query("SELECT organization_id FROM partner WHERE id = $1", [
            args.partnerId,
          ])
        : [];
      if (!args.partnerId || !partner) {
        assertWorkspaceAccess(caller, null);
        throw notFound();
      }
      assertWorkspaceAccess(caller, partner.organization_id as string);

      const feed = await partnerFeed(query, args.partnerId, { preview: true });
      if (!feed) throw notFound();

      return feed;
    },
  [],
);

/**
 * Authorize, then create a site key for a partner: an API key with
 * `partners:feed` alone, tied to the partner, whose secret is returned once.
 * Owners and admins of the partner's workspace, with Partners on. A removed
 * partner gets none
 */
const createPartnerSiteKey = EXPORTABLE(
  () =>
    async (
      input: { partnerId: string },
      caller: Caller,
    ): Promise<CreatedApiKey> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { API_KEY_PEPPER } = await import("lib/config/env.config");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { assertModuleEnabled } = await import("lib/modules");
      const { createApiKey } = await import("lib/apiKeys");
      const { PARTNERS_FEED_SCOPE } = await import("lib/apiKeys/graphqlAccess");

      const { rows } = await dbPool.$client.query(
        `SELECT pa.organization_id, pa.status,
                coalesce(
                  nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''),
                  co.name,
                  ''
                ) AS partner_name
           FROM partner pa
           LEFT JOIN person pe ON pe.id = pa.person_id
           LEFT JOIN company co ON co.id = pa.company_id
          WHERE pa.id = $1`,
        [input.partnerId],
      );
      const partner = rows[0] as
        | { organization_id: string; status: string; partner_name: string }
        | undefined;
      if (!partner) {
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError("Partner not found", {
          extensions: { code: "NOT_FOUND" },
        });
      }

      const organizationId = partner.organization_id;
      assertWorkspaceAccess(caller, organizationId);
      await assertWorkspaceAdmin(caller, organizationId);
      await assertModuleEnabled(dbPool, organizationId, "partners");

      if (!API_KEY_PEPPER)
        throw new GraphQLError("API keys are not enabled on this server");
      if (partner.status === "removed")
        throw new GraphQLError(
          "This partner was removed, so their site cannot feature products",
          { extensions: { code: "PARTNER_REMOVED" } },
        );

      const name = `Site key for ${partner.partner_name.trim() || "partner"}`
        .slice(0, 80)
        .trim();

      return createApiKey(dbPool, API_KEY_PEPPER, {
        organizationId,
        name,
        scopes: [PARTNERS_FEED_SCOPE],
        partnerId: input.partnerId,
      });
    },
  [],
);

/**
 * A partner's product feed, for their own site to show the brand's products
 * it features (lib/partners/feed).
 *
 * - `partnerFeed`: the feed. A partner's site key (`partners:feed`, which
 *   reaches this field only) reads its own partner's; workspace members read
 *   any of their partners' as a preview
 * - `createPartnerSiteKey` (owners and admins, Partners on): mint the
 *   partner's site key. It is revoked like any key (revokeApiKey) and goes
 *   with its partner
 *
 * The picks themselves are the generated `partnerProductPick` rows
 */
const PartnerFeedPlugin = makeExtendSchemaPlugin(() => ({
  typeDefs: gql`
		"""
		One product on a partner's site, public fields only
		"""
		type PartnerFeedItem {
			name: String!
			"""The product's main photo; null when it has none"""
			imageUrl: String
			"""The lowest price a buyer can pick, e.g. 24.00; null when unpriced"""
			price: String
			"""Whether options differ in price, so price is a starting price"""
			fromPrice: Boolean!
			"""ISO 4217 code of the price, e.g. USD"""
			currency: String!
			"""
			The product's Etsy listing, carrying the partner's code
			(?coupon=CODE) so the buyer gets the discount and the sale is
			credited to the partner
			"""
			etsyUrl: String!
			category: String
			"""The picked collections the product is in, as the picks name them"""
			collections: [String!]!
		}

		type PartnerFeed {
			"""
			Whether the partner's site shows the feed: the partner is approved and
			within their dates, the program is active, Partners is on, and the
			partner has a live Etsy code
			"""
			live: Boolean!
			"""Why the feed is off, in the workspace's own preview only"""
			offReason: String
			"""
			The picked products, by name. Empty for a site key while the feed is
			off; the workspace's preview lists them either way
			"""
			items: [PartnerFeedItem!]!
		}

		input CreatePartnerSiteKeyInput {
			partnerId: UUID!
		}

		extend type Query {
			"""
			A partner's product feed. A partner's site key reads its own partner's
			feed (partnerId may be left out); a workspace member names the
			partner and reads the preview
			"""
			partnerFeed(partnerId: UUID): PartnerFeed!
		}

		extend type Mutation {
			"""
			Create a site key for a partner: an API key that reads the partner's
			product feed and nothing else. Its secret is shown only now. Owners
			and admins, with Partners on
			"""
			createPartnerSiteKey(input: CreatePartnerSiteKeyInput!): CreatedApiKey!
		}
	`,
  plans: {
    Query: {
      partnerFeed: EXPORTABLE(
        (context, lambda, object, readPartnerFeed) =>
          (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
            const $caller = object({
              observer: context().get("observer"),
              organizationIds: context().get("organizationIds"),
              organizations: context().get("organizations"),
            }) as Step<Caller>;
            const $args = object({
              partnerId: fieldArgs.getRaw("partnerId"),
            }) as Step<{ partnerId?: string | null }>;

            return lambda([$args, $caller], ([args, caller]) =>
              readPartnerFeed(args, caller),
            );
          },
        [context, lambda, object, readPartnerFeed],
      ),
    },
    Mutation: {
      createPartnerSiteKey: EXPORTABLE(
        (context, createPartnerSiteKey, object, sideEffect) =>
          (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
            const $caller = object({
              observer: context().get("observer"),
              organizationIds: context().get("organizationIds"),
              organizations: context().get("organizations"),
            }) as Step<Caller>;

            return sideEffect(
              [fieldArgs.getRaw("input"), $caller],
              ([input, caller]) =>
                createPartnerSiteKey(input as { partnerId: string }, caller),
            );
          },
        [context, createPartnerSiteKey, object, sideEffect],
      ),
    },
  },
}));

export default PartnerFeedPlugin;
