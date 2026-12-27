/**
 * The reminder an owner gets when a partner's pause reaches 25 days. The
 * partner agreement promises that a look into a possible rule break (a
 * pause, with the partner's commissions held) ends within 30 days, so the
 * owner hears about it with time left to decide. Sent once per pause, from
 * the workspace email to the workspace email, as the monthly digest is
 * (./notify)
 */

import { sql } from "drizzle-orm";

import { sendEmail } from "lib/herald/client";
import describeError from "lib/logging/describeError";
import { fromOf, workspaceSender } from "./notify";

import type { dbPool } from "lib/db/db";
import type { Email } from "./emails";
import type { Send } from "./notify";

type Db = typeof dbPool;

/** Days into a pause when the owner is reminded */
const REMINDER_DAYS = 25;

/** Days the partner agreement gives a look into a possible rule break */
const PAUSE_LIMIT_DAYS = 30;

const DAY_MS = 86_400_000;

const addDays = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

/** A date for an email, e.g. Dec 1, 2026 */
const formatDay = (isoDate: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** One pause's facts, for its reminder */
export interface PauseReminderFacts {
  partnerName: string;
  workspaceName: string;
  /** First day of the pause (YYYY-MM-DD) */
  pausedOn: string;
  /** The day the reminder goes out, in the workspace's time zone */
  day: string;
  reason: string;
  /** Sales made during the pause, waiting for review */
  heldSales: number;
}

/** The owner's reminder that a pause is close to its 30 days, or past them */
export const pauseReminderEmail = (facts: PauseReminderFacts): Email => {
  const days = Math.round(
    (Date.parse(`${facts.day}T00:00:00Z`) -
      Date.parse(`${facts.pausedOn}T00:00:00Z`)) /
      DAY_MS,
  );
  const deadline = formatDay(addDays(facts.pausedOn, PAUSE_LIMIT_DAYS));
  const late = days >= PAUSE_LIMIT_DAYS;

  const paragraphs = [
    `${facts.partnerName} has been paused in your partner program since ${formatDay(facts.pausedOn)}, ${plural(days, "day", "days")} ago. The partner agreement promises to finish looking into a pause within 30 days, ${
      late
        ? `and those 30 days ended on ${deadline}. Decide as soon as you can.`
        : `so decide by ${deadline}.`
    }`,
    `Reason given: ${facts.reason}`,
    facts.heldSales
      ? `${plural(facts.heldSales, "sale is", "sales are")} held for review while they are paused.`
      : "No sales are held for review yet.",
    "Open the partner in Mantle to resume or remove them, and count or exclude their held sales. Tell the partner what you decided.",
    `This reminder is sent once per pause for ${facts.workspaceName}.`,
  ];

  return {
    subject: late
      ? `${facts.partnerName}'s pause is past 30 days`
      : `Decide on ${facts.partnerName}'s pause by ${deadline}`,
    html: paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n"),
    text: paragraphs.join("\n\n"),
  };
};

/**
 * Remind the workspace's owner of each pause that reached 25 days by `day`
 * (its today, in its time zone) and was not reminded of yet. Each pause is
 * claimed before sending (so replicas never send twice) and released if
 * sending fails, so the next day tries again. Without a sender nothing is
 * claimed. Returns how many were sent
 */
export const sendPauseReminders = async (
  db: Db,
  organizationId: string,
  day: string,
  send: Send = sendEmail,
): Promise<number> => {
  const due = (
    await db.execute(
      sql`SELECT p.id,
                 coalesce(nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''), co.name, '') AS name,
                 p.paused_on::text AS paused_on,
                 p.pause_reason,
                 (SELECT count(*) FROM conversion v
                   WHERE v.partner_id = p.id
                     AND v.state = 'review'
                     AND v.review_reason = 'partner_paused')::int AS held_sales
            FROM partner p
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
           WHERE p.organization_id = ${organizationId}
             AND p.status = 'paused'
             AND p.pause_reminder_sent_at IS NULL
             AND p.paused_on <= ${addDays(day, -REMINDER_DAYS)}::date
           ORDER BY p.paused_on, name`,
    )
  ).rows as Record<string, unknown>[];
  if (!due.length) return 0;

  const sender = await workspaceSender(db, organizationId);
  if (!sender) return 0;

  let sent = 0;
  for (const row of due) {
    const partnerId = String(row.id);
    const claimed = await db.execute(
      sql`UPDATE partner SET pause_reminder_sent_at = now()
           WHERE id = ${partnerId}
             AND status = 'paused'
             AND pause_reminder_sent_at IS NULL
       RETURNING id`,
    );
    if (!claimed.rows.length) continue;

    try {
      await send(sender.apiKey, {
        to: sender.address,
        from: fromOf(sender),
        ...pauseReminderEmail({
          partnerName: String(row.name),
          workspaceName: sender.name || "your workspace",
          pausedOn: String(row.paused_on),
          day,
          reason: String(row.pause_reason ?? ""),
          heldSales: Number(row.held_sales),
        }),
      });
      sent++;
    } catch (err) {
      await db.execute(
        sql`UPDATE partner SET pause_reminder_sent_at = NULL WHERE id = ${partnerId}`,
      );
      console.warn(
        `[partners] ${organizationId}: pause reminder failed (${describeError(err)})`,
      );
    }
  }

  return sent;
};
