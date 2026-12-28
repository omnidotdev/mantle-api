import { createHmac, randomBytes } from "node:crypto";

import { sql } from "drizzle-orm";

import describeError from "lib/logging/describeError";
import {
  CATALOG_READ_SCOPE,
  CHANNELS_READ_SCOPE,
  ORDERS_READ_SCOPE,
  ORDERS_WRITE_SCOPE,
  PARTNERS_APPLY_SCOPE,
  PARTNERS_FEED_SCOPE,
  PARTNERS_READ_SCOPE,
} from "./graphqlAccess";

import type { dbPool } from "lib/db/db";

/**
 * Workspace API keys for machines (Herald, a fulfillment service). A key is `mk_` plus 43 random
 * base64url characters (32 bytes), shown once when it is created. Only an
 * HMAC-SHA256 of it under the server pepper (API_KEY_PEPPER) is stored, so the
 * database alone cannot produce or confirm a key
 */

type Db = typeof dbPool;

const API_KEY_PREFIX = "mk_";

/** Read the workspace's people (GET /v1/people) */
export const PEOPLE_READ_SCOPE = "people:read";

/**
 * Every scope a key may be given. `people:read` is the REST people API; the
 * others reach GraphQL (`Authorization: Bearer mk_...`), each limited to the
 * surface in `graphqlAccess`
 */
export const API_KEY_SCOPES: readonly string[] = [
  PEOPLE_READ_SCOPE,
  CATALOG_READ_SCOPE,
  CHANNELS_READ_SCOPE,
  ORDERS_READ_SCOPE,
  ORDERS_WRITE_SCOPE,
  PARTNERS_READ_SCOPE,
  PARTNERS_APPLY_SCOPE,
  PARTNERS_FEED_SCOPE,
];

/**
 * Scopes a workspace key may be given when it is created by name. A partner
 * site key (`partners:feed`) is tied to one partner, so it is created from
 * the partner instead (createPartnerSiteKey)
 */
export const WORKSPACE_KEY_SCOPES: readonly string[] = API_KEY_SCOPES.filter(
  (scope) => scope !== PARTNERS_FEED_SCOPE,
);

const KEY_PATTERN = /^mk_[A-Za-z0-9_-]{43}$/;

/** Characters of the key kept in the clear, to tell keys apart in a list */
const VISIBLE_PREFIX_LENGTH = API_KEY_PREFIX.length + 6;

/** How often a key's last use is recorded, at most */
const LAST_USED_THROTTLE = "1 minute";

/** Keys cannot be created or used: the server has no API_KEY_PEPPER */
export class ApiKeysDisabledError extends Error {
  constructor() {
    super("API keys are not enabled on this server");
    this.name = "ApiKeysDisabledError";
  }
}

/** Whether `key` has the shape of a Mantle key (checked before any lookup) */
export const isWellFormedApiKey = (key: string): boolean =>
  KEY_PATTERN.test(key);

export const hashApiKey = (key: string, pepper: string): string =>
  createHmac("sha256", pepper).update(key).digest("hex");

const generateApiKey = (): string =>
  `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;

export interface CreatedApiKey {
  rowId: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  /** The key itself, returned only here */
  secret: string;
}

/**
 * Store a new key for a workspace, returning its secret once. A partner site
 * key names its partner and has `partners:feed` alone; no other key may have
 * that scope
 */
export const createApiKey = async (
  db: Db,
  pepper: string | undefined,
  input: {
    organizationId: string;
    name: string;
    scopes: string[];
    partnerId?: string | null;
  },
): Promise<CreatedApiKey> => {
  if (!pepper) throw new ApiKeysDisabledError();
  if (
    input.scopes.length === 0 ||
    input.scopes.some((scope) => !API_KEY_SCOPES.includes(scope))
  ) {
    throw new Error("Unknown API key scope");
  }
  const partnerId = input.partnerId ?? null;
  const hasFeedScope = input.scopes.includes(PARTNERS_FEED_SCOPE);
  if (
    hasFeedScope !== (partnerId !== null) ||
    (hasFeedScope && input.scopes.length !== 1)
  ) {
    throw new Error(
      `A partner site key has ${PARTNERS_FEED_SCOPE} alone and names its partner`,
    );
  }

  const secret = generateApiKey();
  const result = await db.execute(
    sql`INSERT INTO api_key (organization_id, name, prefix, key_hash, scopes, partner_id)
        VALUES (${input.organizationId}, ${input.name},
                ${secret.slice(0, VISIBLE_PREFIX_LENGTH)},
                ${hashApiKey(secret, pepper)},
                ${`{${input.scopes.join(",")}}`}::text[],
                ${partnerId})
        RETURNING id, name, prefix, scopes, created_at`,
  );
  const row = result.rows[0] as {
    id: string;
    name: string;
    prefix: string;
    scopes: string[];
    created_at: string;
  };

  return {
    rowId: row.id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes,
    createdAt: new Date(row.created_at).toISOString(),
    secret,
  };
};

/** Revoke a key; a key already revoked stays revoked as it was */
export const revokeApiKey = async (db: Db, id: string): Promise<void> => {
  await db.execute(
    sql`UPDATE api_key SET revoked_at = now()
         WHERE id = ${id} AND revoked_at IS NULL`,
  );
};

export interface VerifiedApiKey {
  id: string;
  organizationId: string;
  scopes: string[];
}

/**
 * The workspace and scopes of a live key, or null for a malformed, unknown or
 * revoked one. Records the key's last use (at most once a minute)
 */
export const verifyApiKey = async (
  db: Db,
  pepper: string | undefined,
  key: string,
): Promise<VerifiedApiKey | null> => {
  if (!pepper) throw new ApiKeysDisabledError();
  if (!isWellFormedApiKey(key)) return null;

  const result = await db.execute(
    sql`SELECT id, organization_id, scopes FROM api_key
         WHERE key_hash = ${hashApiKey(key, pepper)} AND revoked_at IS NULL`,
  );
  const row = result.rows[0] as
    | { id: string; organization_id: string; scopes: string[] }
    | undefined;
  if (!row) return null;

  try {
    await db.execute(
      sql`UPDATE api_key SET last_used_at = now()
           WHERE id = ${row.id}
             AND (last_used_at IS NULL
                  OR last_used_at < now() - ${LAST_USED_THROTTLE}::interval)`,
    );
  } catch (err) {
    // Recording use is best effort; the read itself goes ahead
    console.warn("Could not record API key use:", describeError(err));
  }

  return {
    id: row.id,
    organizationId: row.organization_id,
    scopes: row.scopes,
  };
};
