/**
 * Connecting a partner's Keystone site to the products a brand picked for
 * them, with no key to copy. Keystone asks for the signed-in site owner:
 *
 * - `GET /internal/keystone/partner-programs`: the partnerships of that
 *   person, matched by the email address their Omni account has proven
 * - `POST /internal/keystone/partner-programs/:partnerId/site-key`: a site key
 *   for one of those partnerships, answered once, for Keystone to seal
 * - `DELETE /internal/keystone/site-key`: revoke a key made this way, once
 *   the site no longer uses it
 *
 * Every call carries Keystone's service key (`x-mantle-service-key`), so no
 * other app can ask. The first two also carry the person's own access token
 * (`Authorization: Bearer`), which Mantle verifies itself: Keystone's word is
 * never taken for who someone is. Another person's partnership is answered as
 * not found, and keys and tokens are never logged
 */

import { createHash, timingSafeEqual } from "node:crypto";

import { createAccessTokenVerifier } from "@omnidotdev/providers/auth";
import { sql } from "drizzle-orm";
import { Elysia } from "elysia";

import { createApiKey, hashApiKey, isWellFormedApiKey } from "lib/apiKeys";
import { PARTNERS_FEED_SCOPE } from "lib/apiKeys/graphqlAccess";
import {
  API_KEY_PEPPER,
  AUTH_ISSUER,
  AUTH_JWKS_URL,
  KEYSTONE_PARTNER_CONNECT_KEY,
  KEYSTONE_TOKEN_AUDIENCE,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import { comparableEmail, partnershipsForEmail } from "./partnerEmail";

type Db = typeof dbPool;

/**
 * Set only once a code or link sent to the address was used. The plain
 * `email_verified` claim is true for accounts that never proved theirs, so it
 * must not decide whose partnership this is
 */
const EMAIL_PROVEN_CLAIM =
  "https://manifold.omni.dev/@omni/claims/email_verified_by_proof";

/** How keys made for a Keystone site are named, which also marks them */
const KEY_NAME_PREFIX = "Keystone site for ";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The claims of a verified access token, or throws when it is not accepted */
export type VerifyToken = (token: string) => Promise<Record<string, unknown>>;

interface KeystoneConnectDeps {
  db?: Db;
  pepper?: string;
  serviceKey?: string;
  /** Null when no identity provider is configured, so nobody is signed in */
  verifyToken?: VerifyToken | null;
}

const defaultVerifyToken = (): VerifyToken | null => {
  if (!AUTH_JWKS_URL || !KEYSTONE_PARTNER_CONNECT_KEY) return null;

  const verifier = createAccessTokenVerifier({
    authBaseUrl: AUTH_ISSUER ?? new URL(AUTH_JWKS_URL).origin,
    audience: KEYSTONE_TOKEN_AUDIENCE,
    mode: "enforce",
  });

  return async (token) =>
    (await verifier.verify(token)).claims as Record<string, unknown>;
};

const digest = (value: string) => createHash("sha256").update(value).digest();

type Refusal = { status: number; body: { code: string; error: string } };

const refusal = (status: number, code: string, error: string): Refusal => ({
  status,
  body: { code, error },
});

const NOT_FOUND = refusal(404, "not_found", "Partnership not found");

export const createKeystoneConnectApi = ({
  db = dbPool,
  pepper = API_KEY_PEPPER,
  serviceKey = KEYSTONE_PARTNER_CONNECT_KEY,
  verifyToken = defaultVerifyToken(),
}: KeystoneConnectDeps = {}) => {
  /** Why the calling service is refused, or null for Keystone itself */
  const refuseService = (request: Request): Refusal | null => {
    if (!serviceKey || !pepper)
      return refusal(503, "disabled", "Connecting Keystone sites is off");
    const given = request.headers.get("x-mantle-service-key") ?? "";

    return timingSafeEqual(digest(given), digest(serviceKey))
      ? null
      : refusal(401, "unauthorized", "Invalid service key");
  };

  /** The person's own partnerships, or why they cannot be told of any */
  const partnershipsOf = async (request: Request) => {
    const token = /^Bearer\s+(\S+)$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!token || !verifyToken)
      return refusal(401, "sign_in", "Sign in to continue");

    let claims: Record<string, unknown>;
    try {
      claims = await verifyToken(token);
    } catch (err) {
      console.warn(
        `[partners] Keystone member token not accepted (${describeError(err)})`,
      );
      return refusal(401, "sign_in", "Sign in to continue");
    }

    const email = comparableEmail(claims.email);
    if (!email || claims[EMAIL_PROVEN_CLAIM] !== true)
      return refusal(403, "email_unproven", "Confirm your email address first");

    return partnershipsForEmail(db, email);
  };

  return new Elysia({ name: "keystone-partner-connect" })
    .get("/internal/keystone/partner-programs", async ({ request, set }) => {
      set.headers["Cache-Control"] = "no-store";

      const found = refuseService(request) ?? (await partnershipsOf(request));
      if (!Array.isArray(found)) {
        set.status = found.status;
        return found.body;
      }

      return {
        programs: found.map(({ partnerId, brand, program }) => ({
          partnerId,
          brand,
          program,
        })),
      };
    })
    .post(
      "/internal/keystone/partner-programs/:partnerId/site-key",
      async ({ params, request, set }) => {
        set.headers["Cache-Control"] = "no-store";

        const found = refuseService(request) ?? (await partnershipsOf(request));
        const partnership = Array.isArray(found)
          ? found.find((p) => p.partnerId === params.partnerId.toLowerCase())
          : null;
        if (!Array.isArray(found) || !partnership) {
          const refused = Array.isArray(found) ? NOT_FOUND : found;
          set.status = refused.status;
          return refused.body;
        }

        const siteId = request.headers.get("x-keystone-site") ?? "";
        if (!UUID.test(siteId)) {
          set.status = 400;
          return { code: "invalid_site", error: "Name the site" };
        }

        // Named so the brand can tell the partner's sites apart in its list
        const label = ` (${siteId.slice(0, 8).toLowerCase()})`;
        const name = `${KEY_NAME_PREFIX}${partnership.partnerName || "partner"}`
          .slice(0, 80 - label.length)
          .trim();
        const key = await createApiKey(db, pepper, {
          organizationId: partnership.organizationId,
          name: `${name}${label}`,
          scopes: [PARTNERS_FEED_SCOPE],
          partnerId: partnership.partnerId,
        });

        return { key: key.secret };
      },
    )
    .delete("/internal/keystone/site-key", async ({ request, set }) => {
      set.headers["Cache-Control"] = "no-store";

      const refused = refuseService(request);
      if (refused) {
        set.status = refused.status;
        return refused.body;
      }

      // Whoever holds a key may end it. A key the brand made and sent by hand
      // is left alone: it may be in use elsewhere, and is the brand's to revoke
      const key = request.headers.get("x-mantle-site-key") ?? "";
      if (!isWellFormedApiKey(key) || !pepper) return { revoked: false };
      const result = await db.execute(
        sql`UPDATE api_key SET revoked_at = now()
             WHERE key_hash = ${hashApiKey(key, pepper)}
               AND revoked_at IS NULL
               AND partner_id IS NOT NULL
               AND starts_with(name, ${KEY_NAME_PREFIX})
            RETURNING id`,
      );

      return { revoked: result.rows.length > 0 };
    });
};

const keystoneConnect = createKeystoneConnectApi();

export default keystoneConnect;
