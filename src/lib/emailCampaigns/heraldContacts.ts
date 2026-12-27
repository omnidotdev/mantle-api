import { sql } from "drizzle-orm";

import { PEOPLE_READ_SCOPE, createApiKey, revokeApiKey } from "lib/apiKeys";
import { API_KEY_PEPPER, API_PUBLIC_URL } from "lib/config/env.config";
import { HERALD_PROVIDER } from "lib/emailCampaigns";
import { linkMantle } from "lib/herald/client";
import describeError from "lib/logging/describeError";

import type { dbPool } from "lib/db/db";
import type { HeraldFetch } from "lib/herald/client";

/**
 * Mantle contacts in Herald: Herald audiences read the workspace's people
 * live from Mantle (`GET /v1/people`) with a dedicated `people:read` key.
 * Mantle mints that key, hands it to Herald, and records its id on the Herald
 * connection (`credentials.mantleKeyId`) so it can be rotated and revoked
 */

type Db = typeof dbPool;

/** The name of the key Mantle mints for Herald */
const HERALD_KEY_NAME = "Herald";

interface LinkOptions {
  /** Mantle's public API base, defaults to API_PUBLIC_URL */
  apiUrl?: string;
  /** Secret keys are hashed with, defaults to API_KEY_PEPPER */
  pepper?: string;
  fetchImpl?: HeraldFetch;
}

/**
 * Mint a fresh Herald key and give it to Herald, then revoke the key Herald
 * held before. Returns whether Herald now holds a working key. Never throws
 * for Herald or configuration problems: email sending works without it
 */
export const linkHeraldContacts = async (
  db: Db,
  organizationId: string,
  heraldApiKey: string,
  {
    apiUrl = API_PUBLIC_URL,
    pepper = API_KEY_PEPPER,
    fetchImpl,
  }: LinkOptions = {},
): Promise<boolean> => {
  if (!pepper || !apiUrl) return false;

  const key = await createApiKey(db, pepper, {
    organizationId,
    name: HERALD_KEY_NAME,
    scopes: [PEOPLE_READ_SCOPE],
  });

  try {
    await linkMantle(
      heraldApiKey,
      { apiUrl: apiUrl.replace(/\/$/, ""), apiKey: key.secret },
      fetchImpl,
    );
  } catch (err) {
    // Keys are never logged; Herald errors carry only the status
    console.warn(
      "Could not link Mantle contacts to Herald:",
      describeError(err),
    );
    await revokeApiKey(db, key.rowId);
    return false;
  }

  // Lock the connection so concurrent links each revoke the key they replace
  const result = await db.execute(
    sql`WITH prev AS (
          SELECT id, credentials->>'mantleKeyId' AS old_key_id
            FROM channel_connection
           WHERE organization_id = ${organizationId}
             AND provider = ${HERALD_PROVIDER}
             AND status = 'active'
             FOR UPDATE
        )
        UPDATE channel_connection c
           SET credentials = c.credentials || jsonb_build_object('mantleKeyId', ${key.rowId}::text),
               updated_at = now()
          FROM prev
         WHERE c.id = prev.id
     RETURNING prev.old_key_id`,
  );
  const row = result.rows[0] as { old_key_id: string | null } | undefined;

  // Herald was disconnected meanwhile: the new key has no one to serve
  if (!row) {
    await revokeApiKey(db, key.rowId);
    return false;
  }
  if (row.old_key_id && row.old_key_id !== key.rowId) {
    await revokeApiKey(db, row.old_key_id);
  }

  return true;
};

/**
 * Whether Herald holds a working Mantle key: the connection records one and
 * it is not revoked (keys only work with a server pepper)
 */
export const contactsLinked = async (
  db: Db,
  organizationId: string,
  mantleKeyId: string | undefined,
  pepper: string | undefined = API_KEY_PEPPER,
): Promise<boolean> => {
  if (!pepper || !mantleKeyId) return false;

  const result = await db.execute(
    sql`SELECT 1 FROM api_key
         WHERE id::text = ${mantleKeyId}
           AND organization_id = ${organizationId}
           AND revoked_at IS NULL`,
  );
  return result.rows.length > 0;
};
