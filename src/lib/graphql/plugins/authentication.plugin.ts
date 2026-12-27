import { useGenericAuth } from "@envelop/generic-auth";
import { createOrganizationHydrator } from "@omnidotdev/providers/auth";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { ApiKeysDisabledError, verifyApiKey } from "lib/apiKeys";
import { refusedCoordinates, scopeRefusal } from "lib/apiKeys/graphqlAccess";
import {
  OMNI_CLAIMS_ORGANIZATIONS,
  personalWorkspaceId,
  resolveOrganizationIds,
  toPgTextArray,
} from "lib/auth/workspaceClaims";
import { adminOrganizationIds, withHydratedRoles } from "lib/authz";
import {
  API_KEY_PEPPER,
  AUTH_AUDIENCE,
  AUTH_ISSUER,
  AUTH_JWKS_URL,
  AUTH_USERINFO_URL,
  SERVICE_KEY,
  personalWorkspaceFallback,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";

import type { ResolveUserFn } from "@envelop/generic-auth";
import type { Plugin } from "graphql-yoga";
import type { JWTPayload } from "jose";
import type { OrganizationClaim } from "lib/authz";
import type { GraphQLContext } from "lib/graphql/createGraphqlContext";

interface MantleJWTPayload extends JWTPayload {
  sub: string;
  email?: string;
  name?: string;
  [OMNI_CLAIMS_ORGANIZATIONS]?: unknown;
}

/**
 * Observer type - represents the authenticated entity.
 */
export interface Observer {
  id: string;
  email?: string;
  name?: string;
  /** Set when the caller is a workspace API key rather than a person */
  apiKeyId?: string;
}

/**
 * Every GUC the scope SQL reads, set on every auth path: on a pooled backend
 * an unset GUC reads back as '' (not NULL), never as another request's value
 */
const ANONYMOUS_PG_SETTINGS = {
  "app.service_auth": "false",
  "app.organization_ids": "{}",
  "app.admin_organization_ids": "{}",
};

/**
 * The roles each granted workspace's claim carries (none, for the slim
 * `{ id }` claim Gatekeeper puts in access tokens)
 */
const claimedRoles = (raw: unknown, ids: string[]): OrganizationClaim[] => {
  const entries = Array.isArray(raw) ? raw : [];

  return ids.map((id) => {
    const entry = entries.find(
      (o) => !!o && typeof o === "object" && (o as { id?: unknown }).id === id,
    ) as { roles?: unknown } | undefined;
    const roles = Array.isArray(entry?.roles)
      ? entry.roles.filter((r): r is string => typeof r === "string")
      : [];

    return { id, roles };
  });
};

const jwks = AUTH_JWKS_URL ? createRemoteJWKSet(new URL(AUTH_JWKS_URL)) : null;

/**
 * Pin the token's audience (and issuer) when configured: the identity provider
 * signs tokens for every product's API with the same keys, so without a pinned
 * audience a token minted for another product, or another client, would act
 * here with the caller's full workspace access
 */
const audiences = AUTH_AUDIENCE?.split(",")
  .map((aud) => aud.trim())
  .filter(Boolean);
const verifyOptions = {
  ...(audiences?.length ? { audience: audiences } : {}),
  ...(AUTH_ISSUER ? { issuer: AUTH_ISSUER } : {}),
};

/**
 * Access tokens carry workspace ids only (Gatekeeper slims the claim), so the
 * caller's role in each workspace comes from userinfo, cached per user for a
 * minute. Membership itself always comes from the verified token
 */
export const userinfoUrl =
  AUTH_USERINFO_URL ??
  (AUTH_JWKS_URL
    ? new URL("/oauth2/userinfo", AUTH_JWKS_URL).toString()
    : null);
const roleHydrator = userinfoUrl
  ? createOrganizationHydrator({ userinfoUrl, logPrefix: "[auth]" })
  : null;

/** Answer the request as anonymous: no workspaces, so no org-scoped rows */
const asAnonymous = (ctx: GraphQLContext): null => {
  ctx.organizationIds = [];
  ctx.organizations = [];
  ctx.apiKeyScopes = undefined;
  ctx.pgSettings = ANONYMOUS_PG_SETTINGS;

  return null;
};

/** Workspace API keys are `mk_` bearer tokens; access tokens are JWTs */
const isApiKey = (token: string): boolean => token.startsWith("mk_");

/**
 * Authenticate a workspace API key. It acts as an admin of its own workspace
 * only, and the scope gate below limits every operation it sends to the
 * fields its scopes grant. An unknown or revoked key, or a server without
 * API_KEY_PEPPER, is anonymous
 */
const resolveApiKey = async (
  ctx: GraphQLContext,
  token: string,
): Promise<Observer | null> => {
  let key: Awaited<ReturnType<typeof verifyApiKey>> = null;
  try {
    key = await verifyApiKey(dbPool, API_KEY_PEPPER, token);
  } catch (err) {
    if (!(err instanceof ApiKeysDisabledError)) throw err;
  }
  if (!key) return asAnonymous(ctx);

  const workspace = toPgTextArray([key.organizationId]);
  ctx.organizationIds = [key.organizationId];
  ctx.organizations = [{ id: key.organizationId, roles: ["admin"] }];
  ctx.apiKeyScopes = key.scopes;
  ctx.pgSettings = {
    "app.user_id": `api_key:${key.id}`,
    "app.service_auth": "false",
    "app.organization_ids": workspace,
    "app.admin_organization_ids": workspace,
  };

  return { id: `api_key:${key.id}`, name: "API key", apiKeyId: key.id };
};

/**
 * Validate user session via JWKS token or service key.
 * Sets pgSettings and organizationIds on the GraphQL context
 * for SQL-level organization scoping.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth#getting-started
 */
const resolveCaller = async (
  ctx: GraphQLContext,
  { allowApiKeys }: { allowApiKeys: boolean },
): Promise<Observer | null> => {
  ctx.apiKeyScopes = undefined;

  // Check for service-to-service auth via x-service-key header
  const serviceKey = ctx.request.headers.get("x-service-key");
  if (serviceKey && SERVICE_KEY && serviceKey === SERVICE_KEY) {
    // Service key gets unrestricted access (internal services need cross-org queries)
    // The wildcard '*' is handled by the pgSettings SQL: ANY('{*}') won't match,
    // but service key auth bypasses the scope plugin because organizationIds
    // contains '*' which the sideEffect checks handle
    (ctx as GraphQLContext).organizationIds = ["*"];
    (ctx as GraphQLContext).organizations = [];
    (ctx as GraphQLContext).pgSettings = {
      "app.user_id": "service:internal",
      // Service key: select all rows (no org filter applied via a permissive condition)
      "app.service_auth": "true",
      // Set explicitly even though `app.service_auth` short-circuits the scope
      // predicate: on a pooled backend an unset GUC reads back as '' (not NULL),
      // so every auth path must set every GUC the scope SQL reads
      "app.organization_ids": "{}",
      "app.admin_organization_ids": "{}",
    };

    return {
      id: "service:internal",
      email: "service@internal",
      name: "Internal Service",
    };
  }

  // Fall back to JWT bearer token
  const accessToken = ctx.request.headers
    .get("authorization")
    ?.split("Bearer ")[1];

  if (accessToken && isApiKey(accessToken)) {
    // Only GraphQL enforces a key's scopes; other routes refuse keys
    return allowApiKeys ? resolveApiKey(ctx, accessToken) : asAnonymous(ctx);
  }

  if (!accessToken || !jwks) {
    // Unauthenticated: set empty org IDs (blocks all org-scoped reads)
    (ctx as GraphQLContext).organizationIds = [];
    (ctx as GraphQLContext).organizations = [];
    (ctx as GraphQLContext).pgSettings = ANONYMOUS_PG_SETTINGS;

    return null;
  }

  try {
    const { payload } = await jwtVerify(accessToken, jwks, verifyOptions);
    const claims = payload as MantleJWTPayload;

    // Workspace ids the token grants (never the service wildcard)
    const orgIds = resolveOrganizationIds(claims, {
      personalFallback: personalWorkspaceFallback,
    });

    // A self-hosted caller's derived personal workspace is their own; other
    // workspaces take their roles from the claim, else from userinfo
    const isPersonalFallback =
      personalWorkspaceFallback &&
      orgIds.length === 1 &&
      orgIds[0] === personalWorkspaceId(claims.sub);
    const orgClaims = isPersonalFallback
      ? orgIds.map((id) => ({ id, roles: ["owner"] }))
      : await withHydratedRoles(
          claimedRoles(claims[OMNI_CLAIMS_ORGANIZATIONS], orgIds),
          roleHydrator
            ? () => roleHydrator.hydrate(claims.sub, accessToken)
            : undefined,
        );

    (ctx as GraphQLContext).organizationIds = orgIds;
    (ctx as GraphQLContext).organizations = orgClaims;
    (ctx as GraphQLContext).pgSettings = {
      "app.user_id": claims.sub,
      "app.service_auth": "false",
      "app.organization_ids": toPgTextArray(orgIds),
      "app.admin_organization_ids": toPgTextArray(
        adminOrganizationIds(orgClaims),
      ),
    };

    return {
      id: claims.sub,
      email: claims.email,
      name: claims.name,
    };
  } catch (err) {
    console.error("[auth] JWT verify failed:", describeError(err));
    (ctx as GraphQLContext).organizationIds = [];
    (ctx as GraphQLContext).organizations = [];
    (ctx as GraphQLContext).pgSettings = ANONYMOUS_PG_SETTINGS;

    return null;
  }
};

const resolveUser: ResolveUserFn<Observer, GraphQLContext> = (ctx) =>
  resolveCaller(ctx, { allowApiKeys: true });

/** Who a plain HTTP request is, authenticated exactly as GraphQL does it */
export interface RequestCaller {
  observer: Observer | null;
  /** Workspaces the caller belongs to (`*` for a trusted service) */
  organizationIds: string[];
}

/**
 * Authenticate a non-GraphQL route's request with the same rules as GraphQL:
 * the service key header, else a verified `Authorization: Bearer` access
 * token. A workspace API key is anonymous here: its scopes are enforced on
 * GraphQL operations only
 */
export const authenticateRequest = async (
  request: Request,
): Promise<RequestCaller> => {
  const ctx = { request } as GraphQLContext;
  const observer = await resolveCaller(ctx, { allowApiKeys: false });

  return { observer, organizationIds: ctx.organizationIds ?? [] };
};

/**
 * Refuse an API key's operation, before it runs, unless its scopes grant
 * every field it selects (lib/apiKeys/graphqlAccess). People and services
 * are not affected
 */
const apiKeyScopeGate: Plugin<GraphQLContext> = {
  onExecute({ args, setResultAndStopExecution }) {
    const scopes = args.contextValue.apiKeyScopes;
    if (!scopes) return;
    const refused = refusedCoordinates(
      args.schema,
      args.document,
      scopes,
      args.variableValues as Record<string, unknown> | null | undefined,
    );
    if (refused.length > 0)
      setResultAndStopExecution({ errors: [scopeRefusal(refused)] });
  },
  onSubscribe({ args, setResultAndStopExecution }) {
    if (!args.contextValue.apiKeyScopes) return;
    setResultAndStopExecution({
      errors: [scopeRefusal(["Subscription"])],
    });
  },
};

/**
 * Authentication plugin.
 * Uses "resolve-only" mode to allow unauthenticated queries.
 * Organization scoping is enforced by the OrganizationScope plugin; a
 * workspace API key is also held to its scopes by the gate, which always
 * comes with it so a key can never run ungated.
 * @see https://the-guild.dev/graphql/envelop/plugins/use-generic-auth
 */
const authenticationPlugin: Plugin<GraphQLContext> = {
  onPluginInit({ addPlugin }) {
    addPlugin(
      useGenericAuth({
        contextFieldName: "observer",
        resolveUserFn: resolveUser,
        mode: "resolve-only",
      }) as Plugin<GraphQLContext>,
    );
    addPlugin(apiKeyScopeGate);
  },
};

export default authenticationPlugin;
