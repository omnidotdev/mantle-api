import { sql } from "drizzle-orm";
import { ImapFlow } from "imapflow";

import {
  isBounceNoticeType,
  parseBounceNotice,
  parseHeaderLines,
} from "lib/emailCampaigns/bounceNotices";

import type { dbPool } from "lib/db/db";

/**
 * Reply tracking. Campaign replies land in the sender's own mailbox, which
 * Herald never sees, so the workspace connects that mailbox over IMAP and
 * Mantle marks a recipient replied when a message from their address arrives
 * after their campaign email was sent. Machine-sent mail (out-of-office
 * notices, autoresponders) is not a reply. Bounce notices in the same mailbox
 * mark their recipient bounced: a server that accepts an email and only
 * later fails to deliver it reports to the sender's address, not to Herald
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

/** A bounce notice for one address, and when it arrived */
interface MailboxBounce {
  at: Date;
  reason: string;
}

/** What the mailbox received since a date, keyed by address (lowercase) */
interface MailboxActivity {
  /** Arrival times of messages a person sent from the address */
  replies: Map<string, Date[]>;
  /** Bounce notices reporting the address could not be reached */
  bounces: Map<string, MailboxBounce[]>;
}

export type FetchMailbox = (
  credentials: MailboxCredentials,
  since: Date,
) => Promise<MailboxActivity>;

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
  for (const [name, raw] of parseHeaderLines(rawHeaders)) {
    const value = raw.toLowerCase();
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

/** Headers fetched for every message: the automatic markers and the type */
const FETCHED_HEADERS = [...AUTOMATIC_HEADERS, "content-type"];

const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
};

/**
 * Read the inbox since a date, without marking anything read: who wrote (a
 * person, not an autoresponder) and which addresses bounce notices report
 */
const fetchInboxActivity: FetchMailbox = async (credentials, since) => {
  const imap = client(credentials);
  const replies = new Map<string, Date[]>();
  const bounces = new Map<string, MailboxBounce[]>();

  await imap.connect();
  try {
    const lock = await imap.getMailboxLock("INBOX", { readOnly: true });
    try {
      const uids = await imap.search({ since }, { uid: true });
      const notices: number[] = [];
      if (uids && uids.length > 0) {
        for await (const message of imap.fetch(
          uids,
          { envelope: true, internalDate: true, headers: FETCHED_HEADERS },
          { uid: true },
        )) {
          const headers = message.headers?.toString("utf8") ?? "";
          const contentType =
            parseHeaderLines(headers).find(
              ([name]) => name === "content-type",
            )?.[1] ?? "";
          if (isBounceNoticeType(contentType)) {
            notices.push(message.uid);
            continue;
          }
          if (isAutomaticMessage(headers)) continue;

          const at =
            message.internalDate instanceof Date
              ? message.internalDate
              : message.envelope?.date;
          if (!at) continue;
          for (const from of message.envelope?.from ?? []) {
            const address = from.address?.toLowerCase();
            if (address) push(replies, address, new Date(at));
          }
        }
      }

      // Bounce notices need their body, so they are read in a second pass
      if (notices.length > 0) {
        for await (const message of imap.fetch(
          notices,
          { source: true, internalDate: true },
          { uid: true },
        )) {
          if (!message.source || !(message.internalDate instanceof Date)) {
            continue;
          }
          for (const notice of parseBounceNotice(
            message.source.toString("utf8"),
          )) {
            push(bounces, notice.recipient, {
              at: message.internalDate,
              reason: notice.reason,
            });
          }
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await imap.logout().catch(() => {});
  }

  return { replies, bounces };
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
 * Check the mailbox for every sent recipient (in one campaign, or across the
 * workspace): mark bounced those a bounce notice reported after their email
 * went out, and replied those whose address wrote back after it. Returns how
 * many were newly marked each way
 */
export const checkReplies = async (
  db: Db,
  organizationId: string,
  {
    campaignId,
    fetchMailbox = fetchInboxActivity,
  }: { campaignId?: string; fetchMailbox?: FetchMailbox } = {},
): Promise<{ replied: number; bounced: number }> => {
  const none = { replied: 0, bounced: 0 };
  const credentials = await mailboxCredentials(db, organizationId);
  if (!credentials) return none;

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
  if (rows.length === 0) return none;

  const since = new Date(
    Math.min(...rows.map((row) => Date.parse(row.sent_at))),
  );
  const { replies, bounces } = await fetchMailbox(credentials, since);

  const marked = { ...none };
  for (const row of rows) {
    const sentAt = Date.parse(row.sent_at);
    const address = row.email.toLowerCase();

    const bounce = (bounces.get(address) ?? [])
      .filter((notice) => notice.at.getTime() > sentAt)
      .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
    if (bounce) {
      const updated = await db.execute(
        sql`UPDATE email_recipient SET status = 'bounced', error = ${bounce.reason || null}
             WHERE id = ${row.id} AND status IN ('queued', 'delivered')
             RETURNING id`,
      );
      marked.bounced += updated.rows.length;
      continue;
    }

    const reply = (replies.get(address) ?? [])
      .filter((at) => at.getTime() > sentAt)
      .sort((a, b) => a.getTime() - b.getTime())[0];
    if (!reply) continue;

    const updated = await db.execute(
      sql`UPDATE email_recipient SET replied_at = ${reply.toISOString()}::timestamptz
           WHERE id = ${row.id} AND replied_at IS NULL
           RETURNING id`,
    );
    marked.replied += updated.rows.length;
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
