/**
 * The partner guide, emailed to a partner once their agreement is signed by
 * both sides, so they have it without opening their dashboard. Recording a
 * completed onboarding request marks the guide due (./onboardingState), and
 * the hourly job sends what is due. Partners who signed before that mark
 * existed are never due, so they are not emailed out of the blue
 */

import { sql } from "drizzle-orm";

import { sendEmail } from "lib/herald/client";
import describeError from "lib/logging/describeError";
import { loadGuideFacts } from "./guide";
import { guideDownload } from "./guideVersion";
import { fromOf, workspaceSender } from "./notify";
import { portalUrlOf } from "./portalRoutes";

import type { dbPool } from "lib/db/db";
import type { Email } from "./emails";
import type { Send } from "./notify";

type Db = typeof dbPool;

/**
 * Days a guide stays due. One that could not go out by then (no verified
 * sender, a code not live yet) is left to the dashboard, not sent weeks late
 */
const DUE_DAYS = 30;

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** What the email says besides the attached guide */
export interface GuideEmailFacts {
  brand: string;
  partnerName: string;
  /** Whether they share a link only, with no code to type in */
  isLink: boolean;
  dashboardUrl: string | null;
}

/** The email a partner's guide is attached to */
export const guideEmail = (facts: GuideEmailFacts): Email => {
  const paragraphs = [
    facts.partnerName ? `Hi ${facts.partnerName},` : "Hi,",
    `Thanks for signing, you're all set. Your ${facts.brand} partner guide is attached. It has ${facts.isLink ? "your link" : "your code, your links"} and easy ways to say a post is paid.`,
    ...(facts.dashboardUrl
      ? [
          `You can always get the newest copy from your dashboard: ${facts.dashboardUrl}`,
        ]
      : []),
    "Keep it handy, and just reply if you have any questions.",
  ];
  const html = paragraphs.map((paragraph) => {
    const safe = escapeHtml(paragraph);
    const url = facts.dashboardUrl && escapeHtml(facts.dashboardUrl);

    return `<p>${url ? safe.replace(url, `<a href="${url}">${url}</a>`) : safe}</p>`;
  });

  return {
    subject: `Your ${facts.brand} partner guide`,
    html: [...html, `<p>Thanks,<br>${escapeHtml(facts.brand)}</p>`].join("\n"),
    text: [...paragraphs, `Thanks,\n${facts.brand}`].join("\n\n"),
  };
};

interface GuideEmailDeps {
  /** Sends the email; tests pass their own */
  send?: Send;
  /** Resolves the sender; tests pass their own */
  senderFor?: typeof workspaceSender;
}

/**
 * Email every guide that is due, in workspaces with Partners on: to approved
 * partners of an active program who have an email and a code that works. Each
 * is claimed before sending (so replicas never send twice) and released if
 * sending fails, so the next check tries again. Returns how many were sent
 */
export const sendDueGuides = async (
  db: Db,
  { send = sendEmail, senderFor = workspaceSender }: GuideEmailDeps = {},
): Promise<number> => {
  const due = (
    await db.execute(
      sql`SELECT p.id, p.organization_id, p.program_id,
                 p.guide_due_on::text AS due_on, prog.partner_sender_email,
                 nullif(trim(coalesce(nullif(trim(pe.emails[1]), ''), co.email, '')), '') AS email
            FROM partner p
            JOIN partner_program prog ON prog.id = p.program_id
            JOIN organization_settings s ON s.organization_id = p.organization_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
           WHERE p.guide_due_on > current_date - ${DUE_DAYS}::int
             AND p.agreement_signed_on IS NOT NULL
             AND p.status = 'approved'
             AND prog.status = 'active'
             AND 'partners' = ANY (s.enabled_modules)
           ORDER BY p.guide_due_on, p.id`,
    )
  ).rows as Record<string, string | null>[];

  let sent = 0;
  for (const row of due) {
    const partnerId = String(row.id);
    const organizationId = String(row.organization_id);
    if (!row.email) continue;

    let claimed = false;
    try {
      const facts = await loadGuideFacts(db, partnerId);
      if (!facts?.code) continue;

      const sender = await senderFor(
        db,
        organizationId,
        row.partner_sender_email,
      );
      if (!sender) continue;

      const dashboardUrl = portalUrlOf(String(row.program_id));
      const guide = await guideDownload(db, partnerId, dashboardUrl);
      if (!guide) continue;

      claimed =
        (
          await db.execute(
            sql`UPDATE partner SET guide_due_on = NULL, updated_at = now()
                 WHERE id = ${partnerId} AND guide_due_on IS NOT NULL
             RETURNING id`,
          )
        ).rows.length > 0;
      if (!claimed) continue;

      await send(sender.apiKey, {
        to: row.email,
        from: fromOf(sender),
        replyTo: sender.address,
        ...guideEmail({
          brand: facts.brand,
          partnerName: facts.partnerName,
          isLink: facts.channel === "link",
          dashboardUrl,
        }),
        attachments: [
          {
            filename: guide.fileName,
            content: Buffer.from(guide.pdf).toString("base64"),
            contentType: "application/pdf",
          },
        ],
      });
      sent++;
    } catch (err) {
      if (claimed)
        await db.execute(
          sql`UPDATE partner SET guide_due_on = ${row.due_on}::date, updated_at = now()
               WHERE id = ${partnerId}`,
        );
      console.warn(
        `[partners] ${organizationId}: guide email to partner ${partnerId} failed (${describeError(err)})`,
      );
    }
  }

  return sent;
};
