import { sql } from "drizzle-orm";

import type { dbPool } from "lib/db/db";

/**
 * Email campaigns sent from Mantle before email moved to Herald, which now
 * writes and sends it. Campaigns are read-only history: Herald's webhook still
 * records late delivery and engagement events on their recipients, and the
 * workspace's Herald connection lives here
 */

type Db = typeof dbPool;

/** The `provider` of a workspace's Herald connection in `channel_connection` */
export const HERALD_PROVIDER = "herald";

export interface HeraldCredentials {
  apiKey: string;
  webhookId: string;
  webhookSecret: string;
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
  if (!credentials?.apiKey || !credentials.webhookSecret) return null;

  return credentials as HeraldCredentials;
};

/** A message event Herald POSTs to the campaign webhook */
export interface HeraldEvent {
  event: string;
  messageId: string;
  timestamp: string;
}

/**
 * Record a Herald event on the recipient it belongs to, within the workspace
 * the webhook is for. Opens and clicks keep their first time (and count
 * opens); an open or click also proves delivery. Returns whether a recipient
 * matched
 */
export const applyHeraldEvent = async (
  db: Db,
  organizationId: string,
  event: HeraldEvent,
): Promise<boolean> => {
  const at = Number.isNaN(Date.parse(event.timestamp))
    ? new Date().toISOString()
    : event.timestamp;

  const update = (() => {
    switch (event.event) {
      case "delivered":
        return sql`status = CASE WHEN r.status = 'queued' THEN 'delivered' ELSE r.status END,
                   delivered_at = coalesce(r.delivered_at, ${at}::timestamptz)`;
      case "bounced":
      case "complained":
      case "failed":
        return sql`status = ${event.event}`;
      case "opened":
        return sql`status = CASE WHEN r.status = 'queued' THEN 'delivered' ELSE r.status END,
                   opened_at = coalesce(r.opened_at, ${at}::timestamptz),
                   open_count = r.open_count + 1`;
      case "clicked":
        return sql`status = CASE WHEN r.status = 'queued' THEN 'delivered' ELSE r.status END,
                   clicked_at = coalesce(r.clicked_at, ${at}::timestamptz)`;
      default:
        return null;
    }
  })();
  if (!update) return false;

  const result = await db.execute(
    sql`UPDATE email_recipient r SET ${update}
          FROM email_campaign c
         WHERE r.campaign_id = c.id
           AND c.organization_id = ${organizationId}
           AND r.herald_message_id = ${event.messageId}
         RETURNING r.id`,
  );

  return result.rows.length > 0;
};
