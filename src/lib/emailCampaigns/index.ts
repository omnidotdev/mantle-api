import { sql } from "drizzle-orm";

import { HERALD_BATCH_SIZE, sendBatch } from "lib/herald/client";

import type { dbPool } from "lib/db/db";
import type { HeraldBatchResult, HeraldMessage } from "lib/herald/client";

/**
 * Email campaigns: a template sent to chosen contacts through the workspace's
 * Herald connection, with each recipient's delivery and engagement tracked on
 * the campaign and visible on the contact
 */

type Db = typeof dbPool;

/** The `provider` of a workspace's Herald connection in `channel_connection` */
export const HERALD_PROVIDER = "herald";

export interface HeraldCredentials {
  apiKey: string;
  webhookId: string;
  webhookSecret: string;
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

/** The domain of an address, from `Name <a@b.c>` or `a@b.c` */
export const addressDomain = (address: string): string | null => {
  const match = /<([^>]+)>/.exec(address);
  const email = (match?.[1] ?? address).trim();
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(at + 1).toLowerCase() : null;
};

/**
 * Merge variables for one contact. `agency` and `company` are the same value
 * (the contact's primary company), so a press template can say either
 */
const recipientVariables = (person: {
  firstName: string;
  lastName: string;
  companyName: string | null;
}): Record<string, string> => {
  const company = person.companyName ?? "";
  return {
    firstName: person.firstName,
    lastName: person.lastName,
    fullName: [person.firstName, person.lastName].filter(Boolean).join(" "),
    company,
    agency: company,
  };
};

/**
 * Add contacts to a draft campaign, each at their first email address. A
 * contact without an email, from another workspace, or already on the
 * campaign is skipped
 */
export const addRecipients = async (
  db: Db,
  campaignId: string,
  organizationId: string,
  personIds: string[],
): Promise<{ added: number; skipped: number }> => {
  if (personIds.length === 0) return { added: 0, skipped: 0 };

  const people = await db.execute(
    sql`SELECT p.id, p.first_name, p.last_name, p.emails[1] AS email,
               (SELECT c.name FROM company_member m
                  JOIN company c ON c.id = m.company_id
                 WHERE m.person_id = p.id
                 ORDER BY m.is_primary DESC NULLS LAST, m.created_at
                 LIMIT 1) AS company_name
          FROM person p
         WHERE p.organization_id = ${organizationId}
           AND p.id = ANY(${`{${personIds.join(",")}}`}::uuid[])`,
  );

  let added = 0;
  for (const row of people.rows as {
    id: string;
    first_name: string;
    last_name: string;
    email: string | null;
    company_name: string | null;
  }[]) {
    if (!row.email) continue;
    const variables = recipientVariables({
      firstName: row.first_name,
      lastName: row.last_name,
      companyName: row.company_name,
    });
    const inserted = await db.execute(
      sql`INSERT INTO email_recipient (campaign_id, person_id, email, variables)
          VALUES (${campaignId}, ${row.id}, ${row.email.toLowerCase()}, ${JSON.stringify(variables)}::jsonb)
          ON CONFLICT (campaign_id, email) DO NOTHING
          RETURNING id`,
    );
    added += inserted.rows.length;
  }

  return { added, skipped: personIds.length - added };
};

export interface CampaignContent {
  id: string;
  fromAddress: string;
  replyTo: string | null;
  subject: string;
  html: string;
  text: string;
}

const toMessage = (
  campaign: CampaignContent,
  to: string,
  variables: Record<string, string>,
  metadata: Record<string, string>,
): HeraldMessage => ({
  to,
  from: campaign.fromAddress,
  ...(campaign.replyTo ? { replyTo: campaign.replyTo } : {}),
  subject: campaign.subject,
  html: campaign.html,
  ...(campaign.text ? { text: campaign.text } : {}),
  variables,
  trackOpens: true,
  trackClicks: false,
  metadata,
});

/**
 * Send one copy to `to`, merged with the first recipient's variables so the
 * preview reads like the real thing. Nothing is recorded on the campaign
 */
export const sendTest = async (
  db: Db,
  apiKey: string,
  campaign: CampaignContent,
  to: string,
): Promise<HeraldBatchResult> => {
  const first = await db.execute(
    sql`SELECT variables FROM email_recipient
         WHERE campaign_id = ${campaign.id}
         ORDER BY created_at LIMIT 1`,
  );
  const variables = (first.rows[0]?.variables as Record<string, string>) ?? {
    firstName: "there",
    agency: "your outlet",
    company: "your outlet",
  };

  const [result] = await sendBatch(apiKey, [
    toMessage(campaign, to, variables, {
      campaignId: campaign.id,
      test: "true",
    }),
  ]);
  if (!result) throw new Error("Herald returned no result");

  return result;
};

/**
 * Send to every recipient still pending, in batches, recording each Herald
 * message id (or the refusal) on its recipient. Safe to re-run: only pending
 * recipients are sent, so a retry never sends anyone a second copy
 */
const sendToRecipients = async (
  db: Db,
  apiKey: string,
  campaign: CampaignContent,
): Promise<{ sent: number; failed: number }> => {
  const pending = await db.execute(
    sql`SELECT id, email, variables FROM email_recipient
         WHERE campaign_id = ${campaign.id} AND status = 'pending'
         ORDER BY created_at`,
  );
  const rows = pending.rows as {
    id: string;
    email: string;
    variables: Record<string, string>;
  }[];

  let sent = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i += HERALD_BATCH_SIZE) {
    const batch = rows.slice(i, i + HERALD_BATCH_SIZE);
    const results = await sendBatch(
      apiKey,
      batch.map((row) => ({
        ...toMessage(campaign, row.email, row.variables, {
          campaignId: campaign.id,
          recipientId: row.id,
        }),
        // One recipient is emailed at most once, even if a send is retried
        // after Herald took the message but Mantle never heard back
        idempotencyKey: `mantle-campaign-recipient-${row.id}`,
      })),
    );

    for (const result of results) {
      const row = batch[result.index];
      if (!row) continue;
      if (result.ok && result.id) {
        sent++;
        await db.execute(
          sql`UPDATE email_recipient
                 SET status = 'queued', herald_message_id = ${result.id},
                     sent_at = now(), error = NULL
               WHERE id = ${row.id}`,
        );
      } else {
        failed++;
        const error = result.ok
          ? "Recipient unsubscribed"
          : `${result.code}: ${result.error}`;
        await db.execute(
          sql`UPDATE email_recipient SET status = 'failed', error = ${error}
               WHERE id = ${row.id}`,
        );
      }
    }
  }

  return { sent, failed };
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

/**
 * Claim a draft or scheduled campaign and send it to every pending
 * recipient. Returns null when it was already claimed (sent, or being sent).
 * A Herald failure returns it to where it was (draft, or scheduled to retry)
 * and rethrows; a retry sends only the recipients still pending
 */
export const sendCampaignNow = async (
  db: Db,
  apiKey: string,
  campaign: CampaignContent,
): Promise<{ sent: number; failed: number } | null> => {
  const claimed = await db.execute(
    sql`UPDATE email_campaign SET status = 'sending', updated_at = now()
         WHERE id = ${campaign.id} AND status IN ('draft', 'scheduled')
         RETURNING (SELECT status FROM email_campaign WHERE id = ${campaign.id}) AS previous`,
  );
  if (claimed.rows.length === 0) return null;
  const previous = (claimed.rows[0]?.previous as string | undefined) ?? "draft";

  let outcome: { sent: number; failed: number };
  try {
    outcome = await sendToRecipients(db, apiKey, campaign);
  } catch (err) {
    await db.execute(
      sql`UPDATE email_campaign SET status = ${previous === "scheduled" ? "scheduled" : "draft"}, updated_at = now()
           WHERE id = ${campaign.id}`,
    );
    throw err;
  }

  await db.execute(
    sql`UPDATE email_campaign
           SET status = 'sent', sent_at = now(), scheduled_at = NULL, updated_at = now()
         WHERE id = ${campaign.id}`,
  );
  return outcome;
};

/**
 * Return scheduled campaigns stuck mid-send (the server stopped during the
 * send) to scheduled, so the scheduler finishes them. Safe because every
 * recipient's send carries an idempotency key: anyone Herald already emailed
 * is not emailed again
 */
const STUCK_AFTER_MINUTES = 10;
const recoverStuckSends = (db: Db) =>
  db.execute(
    sql`UPDATE email_campaign SET status = 'scheduled', updated_at = now()
         WHERE status = 'sending' AND scheduled_at IS NOT NULL
           AND updated_at < now() - make_interval(mins => ${STUCK_AFTER_MINUTES})`,
  );

/** Scheduled campaigns whose time has come, across every workspace */
export const dueCampaigns = async (
  db: Db,
): Promise<(CampaignContent & { organizationId: string })[]> => {
  await recoverStuckSends(db);
  return (
    await db.execute(
      sql`SELECT id, organization_id, from_address, reply_to, subject, html, text
            FROM email_campaign
           WHERE status = 'scheduled' AND scheduled_at <= now()
           ORDER BY scheduled_at`,
    )
  ).rows.map((row) => ({
    id: row.id as string,
    organizationId: row.organization_id as string,
    fromAddress: row.from_address as string,
    replyTo: (row.reply_to as string | null) ?? null,
    subject: row.subject as string,
    html: row.html as string,
    text: row.text as string,
  }));
};
