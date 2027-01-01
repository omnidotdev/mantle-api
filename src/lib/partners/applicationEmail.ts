/**
 * Telling a workspace that someone waits for review: a person who applied
 * from its site, or who was invited and sent their details. The hourly job
 * emails the workspace's own address (Settings), as the monthly digest does,
 * with everyone new to it in one email per program, so a form flood is never
 * a flood of email. Nothing goes to the people themselves
 */

import { sql } from "drizzle-orm";

import { sendEmail } from "lib/herald/client";
import describeError from "lib/logging/describeError";
import { applicationsToReview } from "./emails";
import { fromOf, workspaceSender } from "./notify";

import type { dbPool } from "lib/db/db";
import type { Send } from "./notify";

type Db = typeof dbPool;

interface ApplicationAlertDeps {
  /** Sends the email; tests pass their own */
  send?: Send;
  /** Resolves the sender; tests pass their own */
  senderFor?: typeof workspaceSender;
}

/**
 * Email each program's owner who started waiting since the last email.
 * Claimed before sending (so replicas never send twice) and released if
 * sending fails, so the next check tries again. Returns how many were sent
 */
export const sendApplicationAlerts = async (
  db: Db,
  { send = sendEmail, senderFor = workspaceSender }: ApplicationAlertDeps = {},
): Promise<number> => {
  const programs = (
    await db.execute(
      sql`SELECT DISTINCT prog.id, prog.organization_id, prog.name
            FROM partner_application a
            JOIN partner_program prog ON prog.id = a.program_id
            JOIN organization_settings s ON s.organization_id = a.organization_id
           WHERE a.status = 'new' AND a.review_notified_at IS NULL
             AND 'partners' = ANY (s.enabled_modules)`,
    )
  ).rows as { id: string; organization_id: string; name: string }[];

  let sent = 0;
  for (const program of programs) {
    let claimed: { id: string; name: string; invited: boolean }[] = [];
    try {
      const sender = await senderFor(db, program.organization_id);
      if (!sender) continue;

      claimed = (
        await db.execute(
          sql`UPDATE partner_application SET review_notified_at = now()
               WHERE program_id = ${program.id} AND status = 'new'
                 AND review_notified_at IS NULL
           RETURNING id, name, confirmed_at IS NOT NULL AS invited`,
        )
      ).rows as typeof claimed;
      if (!claimed.length) continue;

      await send(sender.apiKey, {
        to: sender.address,
        from: fromOf(sender),
        ...applicationsToReview(claimed, program.name),
      });
      sent++;
    } catch (err) {
      for (const { id } of claimed)
        await db.execute(
          sql`UPDATE partner_application SET review_notified_at = NULL WHERE id = ${id}`,
        );
      console.warn(
        `[partners] ${program.organization_id}: email about applications to review failed (${describeError(err)})`,
      );
    }
  }

  return sent;
};
