import { sql } from "drizzle-orm";

import type { dbPool } from "lib/db/db";

/**
 * The workspace's Herald connection. Herald writes and sends email and owns
 * its events; campaigns sent from Mantle before the move are read-only history
 */

type Db = typeof dbPool;

/** The `provider` of a workspace's Herald connection in `channel_connection` */
export const HERALD_PROVIDER = "herald";

export interface HeraldCredentials {
  apiKey: string;
  /** The `people:read` key Herald reads Mantle people with, when linked */
  mantleKeyId?: string;
}

/** The workspace's Herald connection, or null when it has none */
export const heraldCredentials = async (
  db: Db,
  organizationId: string,
): Promise<HeraldCredentials | null> => {
  const result = await db.execute(
    sql`SELECT credentials FROM channel_connection
         WHERE organization_id = ${organizationId}
           AND provider = ${HERALD_PROVIDER}
           AND status = 'active'`,
  );
  const credentials = result.rows[0]?.credentials as
    | Partial<HeraldCredentials>
    | undefined;
  if (!credentials?.apiKey) return null;

  return credentials as HeraldCredentials;
};
