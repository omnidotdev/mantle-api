import { GraphQLError } from "graphql";

import describeError from "lib/logging/describeError";

import type { Observer } from "lib/graphql/plugins/authentication.plugin";
import type { SignetOwner } from "./client";

/** Reads the caller's userinfo with their access token; tests pass their own */
type FetchUserInfo = (
  accessToken: string,
) => Promise<{ sub?: unknown; email?: unknown; name?: unknown }>;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * The signed-in person Signet sends on behalf of: their Gatekeeper user id
 * (the access token's subject, which is the observer id), email and name.
 * Access tokens may carry no email, so it is read from userinfo with the
 * caller's own token when missing (and only when userinfo names the same
 * subject). A workspace API key or a trusted service is no person and is
 * refused
 */
export const signetOwnerOf = async (
  observer: Observer | null | undefined,
  request: Request | undefined,
  fetchUserInfo: FetchUserInfo | null,
): Promise<Omit<SignetOwner, "organizationId">> => {
  if (
    !observer ||
    observer.apiKeyId ||
    observer.id.startsWith("service:") ||
    observer.id.startsWith("api_key:")
  )
    throw new GraphQLError(
      "Only a signed-in owner or admin can send onboarding",
      { extensions: { code: "FORBIDDEN" } },
    );

  let email = text(observer.email);
  let name = text(observer.name);

  const accessToken = request?.headers
    .get("authorization")
    ?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!email && accessToken && fetchUserInfo) {
    try {
      const info = await fetchUserInfo(accessToken);
      if (info.sub === observer.id) {
        email = text(info.email);
        name ??= text(info.name);
      }
    } catch (err) {
      console.warn(`[signet] userinfo lookup failed (${describeError(err)})`);
    }
  }

  if (!email)
    throw new GraphQLError(
      "Your account has no email address, so Signet cannot send for you",
      { extensions: { code: "OWNER_NO_EMAIL" } },
    );

  return { id: observer.id, email, name };
};
