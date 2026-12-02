import { sql } from "drizzle-orm";
import { ImapFlow } from "imapflow";

import type { dbPool } from "lib/db/db";

/**
 * Reply tracking. Campaign replies land in the sender's own mailbox, which
 * Herald never sees, so the workspace connects that mailbox over IMAP and
 * Mantle marks a recipient replied when a message from their address arrives
 * after their campaign email was sent. Machine-sent mail (out-of-office
 * notices, autoresponders) is not a reply
 */

type Db = typeof dbPool;

/** The `provider` of a workspace's reply mailbox in `channel_connection` */
export const IMAP_PROVIDER = "imap";

export interface MailboxCredentials {
  host: string;
  port: number;
  username: string;
  password: string;
}

/** Earliest message time per sender address (lowercase) since `since` */
export type FetchReplies = (
  credentials: MailboxCredentials,
  since: Date,
) => Promise<Map<string, Date[]>>;

/** How far back reply tracking looks; older sends are no longer checked */
const LOOKBACK_DAYS = 60;

/** Headers that mark a message as sent by software rather than a person */
const AUTOMATIC_HEADERS = [
  "auto-submitted",
  "x-autoreply",
  "x-autorespond",
  "x-auto-response",
  "precedence",
];

/** `Precedence` values autoresponders and list software set */
const AUTOMATIC_PRECEDENCE = new Set(["auto_reply", "bulk", "junk", "list"]);

/**
 * Whether raw message headers mark it as automatic: any `Auto-Submitted`
 * other than `no` (RFC 3834), an autoresponder header, or a bulk `Precedence`
 */
export const isAutomaticMessage = (rawHeaders: string): boolean => {
  const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line
      .slice(colon + 1)
      .trim()
      .toLowerCase();
    if (name === "auto-submitted") {
      if (value && value !== "no") return true;
    } else if (name === "precedence") {
      if (AUTOMATIC_PRECEDENCE.has(value)) return true;
    } else if (AUTOMATIC_HEADERS.includes(name)) {
      return true;
    }
  }
  return false;
};

const client = (credentials: MailboxCredentials) =>
  new ImapFlow({
    host: credentials.host,
    port: credentials.port,
    secure: credentials.port === 993,
    auth: { user: credentials.username, pass: credentials.password },
    logger: false,
  });

/** Throw unless the mailbox accepts these credentials */
export const verifyMailbox = async (
  credentials: MailboxCredentials,
): Promise<void> => {
  const imap = client(credentials);
  await imap.connect();
  await imap.logout();
};

/**
 * Read the inbox's senders and arrival times since a date, skipping
 * automatic messages, without marking anything read
 */
const fetchInboxReplies: FetchReplies = async (credentials, since) => {
  const imap = client(credentials);
  const senders = new Map<string, Date[]>();

  await imap.connect();
  try {
    const lock = await imap.getMailboxLock("INBOX", { readOnly: true });
    try {
      const uids = await imap.search({ since }, { uid: true });
      if (uids && uids.length > 0) {
        for await (const message of imap.fetch(
          uids,
          { envelope: true, internalDate: true, headers: AUTOMATIC_HEADERS },
          { uid: true },
        )) {
          if (isAutomaticMessage(message.headers?.toString("utf8") ?? "")) {
            continue;
          }
          const at =
            message.internalDate instanceof Date
              ? message.internalDate
              : message.envelope?.date;
          if (!at) continue;
          for (const from of message.envelope?.from ?? []) {
            const address = from.address?.toLowerCase();
            if (!address) continue;
            const list = senders.get(address) ?? [];
            list.push(new Date(at));
            senders.set(address, list);
          }
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await imap.logout().catch(() => {});
  }

  return senders;
};

/** The workspace's reply mailbox, or null when it has none */
export const mailboxCredentials = async (
  db: Db,
  organizationId: string,
): Promise<MailboxCredentials | null> => {
  const result = await db.execute(
    sql`SELECT credentials FROM channel_connection
         WHERE organization_id = ${organizationId}
           AND provider = ${IMAP_PROVIDER}
           AND status = 'active'`,
  );
  const credentials = result.rows[0]?.credentials as
    | Partial<MailboxCredentials>
    | undefined;
  if (
    !credentials?.host ||
    !credentials.port ||
    !credentials.username ||
    !credentials.password
  ) {
    return null;
  }

  return credentials as MailboxCredentials;
};

/**
 * Mark replied every sent recipient (in one campaign, or across the
 * workspace) whose address wrote to the mailbox after their email went out.
 * Returns how many were newly marked
 */
export const checkReplies = async (
  db: Db,
  organizationId: string,
  {
    campaignId,
    fetchReplies = fetchInboxReplies,
  }: { campaignId?: string; fetchReplies?: FetchReplies } = {},
): Promise<number> => {
  const credentials = await mailboxCredentials(db, organizationId);
  if (!credentials) return 0;

  const waiting = await db.execute(
    sql`SELECT r.id, r.email, r.sent_at
          FROM email_recipient r
          JOIN email_campaign c ON c.id = r.campaign_id
         WHERE c.organization_id = ${organizationId}
           ${campaignId ? sql`AND c.id = ${campaignId}` : sql``}
           AND r.replied_at IS NULL
           AND r.sent_at IS NOT NULL
           AND r.status IN ('queued', 'delivered')
           AND r.sent_at > now() - make_interval(days => ${LOOKBACK_DAYS})`,
  );
  const rows = waiting.rows as { id: string; email: string; sent_at: string }[];
  if (rows.length === 0) return 0;

  const since = new Date(
    Math.min(...rows.map((row) => Date.parse(row.sent_at))),
  );
  const senders = await fetchReplies(credentials, since);

  let marked = 0;
  for (const row of rows) {
    const sentAt = Date.parse(row.sent_at);
    const reply = (senders.get(row.email.toLowerCase()) ?? [])
      .filter((at) => at.getTime() > sentAt)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    if (!reply) continue;

    const updated = await db.execute(
      sql`UPDATE email_recipient SET replied_at = ${reply.toISOString()}::timestamptz
           WHERE id = ${row.id} AND replied_at IS NULL
           RETURNING id`,
    );
    marked += updated.rows.length;
  }

  return marked;
};

/** Every workspace with a reply mailbox, for the background check */
export const workspacesWithMailbox = async (db: Db): Promise<string[]> =>
  (
    await db.execute(
      sql`SELECT organization_id FROM channel_connection
           WHERE provider = ${IMAP_PROVIDER} AND status = 'active'`,
    )
  ).rows.map((row) => row.organization_id as string);
