import { sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import {
  ApiKeysDisabledError,
  PEOPLE_READ_SCOPE,
  verifyApiKey,
} from "lib/apiKeys";
import { API_KEY_PEPPER } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import {
  InvalidCursorError,
  SavedViewNotFoundError,
  resolvePeople,
} from "lib/people/resolvePeople";

interface PeopleApiDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /** Secret keys are hashed with, defaults to API_KEY_PEPPER */
  pepper?: string;
}

/** A boolean query param: absent or `false`/`0` is false, `true`/`1` is true */
const flag = (value: string | undefined): boolean | null => {
  if (value === undefined || value === "" || value === "false" || value === "0")
    return false;
  if (value === "true" || value === "1") return true;
  return null;
};

/** The key from `Authorization: Bearer mk_...`, or null */
const bearerToken = (header: string | undefined): string | null => {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1] ?? null;
};

/** Why a request cannot read people */
type Refusal = { status: number; error: string; challenge?: boolean };

/**
 * The workspace of a live `people:read` key from the request, or why the
 * request is refused
 */
const authorize = async (
  db: typeof dbPool,
  pepper: string | undefined,
  authorization: string | undefined,
): Promise<{ organizationId: string } | Refusal> => {
  const disabled = {
    status: 503,
    error: "API keys are not enabled on this server",
  };
  if (!pepper) return disabled;

  const token = bearerToken(authorization);
  let key: Awaited<ReturnType<typeof verifyApiKey>> = null;
  try {
    key = token ? await verifyApiKey(db, pepper, token) : null;
  } catch (err) {
    if (err instanceof ApiKeysDisabledError) return disabled;
    throw err;
  }
  if (!key) return { status: 401, error: "Invalid API key", challenge: true };
  if (!key.scopes.includes(PEOPLE_READ_SCOPE)) {
    return { status: 403, error: "This API key cannot read people" };
  }

  return { organizationId: key.organizationId };
};

/**
 * `GET /v1/people`: a workspace's people for machine readers, authenticated
 * by a workspace API key with the `people:read` scope
 * (`Authorization: Bearer mk_...`). The key's workspace is the only one read.
 *
 * Query params: `view` (a saved people view's id; omitted means everyone),
 * `cursor` (the previous page's `nextCursor`), `limit` (page size, capped),
 * and `require_email`, `require_consent`, `exclude_internal` (`true`/`false`).
 * Responds `{ data, nextCursor }`, ordered by id.
 *
 * No server pepper is a 503, a missing, malformed, unknown or revoked key a
 * 401, a key without the scope a 403, a view outside the key's workspace a
 * 404, and a bad param a 400. Keys are never logged.
 *
 * `GET /v1/views`: the same key's workspace's saved people views, to choose
 * one as `view`. Responds `{ data: [{ id, name }] }` in the workspace's own
 * order (position, then name), refusing keys exactly as `/v1/people` does
 */
export const createPeopleApi = ({
  db = dbPool,
  pepper = API_KEY_PEPPER,
}: PeopleApiDeps = {}) =>
  new Elysia({ name: "people-api" })
    .get(
      "/v1/people",
      async ({ headers, query, set }) => {
        set.headers["Cache-Control"] = "no-store";

        const key = await authorize(db, pepper, headers.authorization);
        if ("error" in key) {
          set.status = key.status;
          if (key.challenge) set.headers["WWW-Authenticate"] = "Bearer";
          return { error: key.error };
        }

        const requireEmail = flag(query.require_email);
        const requireConsent = flag(query.require_consent);
        const excludeInternal = flag(query.exclude_internal);
        if (
          requireEmail === null ||
          requireConsent === null ||
          excludeInternal === null
        ) {
          set.status = 400;
          return {
            error:
              "require_email, require_consent and exclude_internal must be true or false",
          };
        }

        let limit: number | undefined;
        if (query.limit !== undefined && query.limit !== "") {
          if (!/^\d+$/.test(query.limit)) {
            set.status = 400;
            return { error: "limit must be a positive whole number" };
          }
          limit = Number(query.limit);
        }

        try {
          const page = await resolvePeople(db, {
            organizationId: key.organizationId,
            savedViewId: query.view || null,
            cursor: query.cursor || null,
            limit,
            requireEmail,
            requireConsent,
            excludeInternal,
          });

          return { data: page.people, nextCursor: page.nextCursor };
        } catch (err) {
          if (err instanceof SavedViewNotFoundError) {
            set.status = 404;
            return { error: "Saved view not found" };
          }
          if (err instanceof InvalidCursorError) {
            set.status = 400;
            return { error: "Invalid cursor" };
          }
          throw err;
        }
      },
      {
        headers: t.Object({ authorization: t.Optional(t.String()) }),
        query: t.Object({
          view: t.Optional(t.String()),
          cursor: t.Optional(t.String()),
          limit: t.Optional(t.String()),
          require_email: t.Optional(t.String()),
          require_consent: t.Optional(t.String()),
          exclude_internal: t.Optional(t.String()),
        }),
      },
    )
    .get(
      "/v1/views",
      async ({ headers, set }) => {
        set.headers["Cache-Control"] = "no-store";

        const key = await authorize(db, pepper, headers.authorization);
        if ("error" in key) {
          set.status = key.status;
          if (key.challenge) set.headers["WWW-Authenticate"] = "Bearer";
          return { error: key.error };
        }

        const result = await db.execute(
          sql`SELECT id, name FROM saved_view
               WHERE organization_id = ${key.organizationId}
                 AND entity = 'person'
               ORDER BY position, name, id`,
        );

        return {
          data: (result.rows as { id: string; name: string }[]).map((row) => ({
            id: row.id,
            name: row.name,
          })),
        };
      },
      { headers: t.Object({ authorization: t.Optional(t.String()) }) },
    );

const peopleApi = createPeopleApi();

export default peopleApi;
