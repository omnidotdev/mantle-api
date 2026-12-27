/**
 * What follows a partner's status change, kept by the API so it holds
 * whichever client made the change: a removed partner earns on sales through
 * the removal day and none after, and a paused one's sales wait for review
 * from the first day of the pause
 */

import { isTimeZone, localDay } from "lib/time/localDay";

/** Runs one statement, in whatever transaction the caller holds */
export type LifecycleQuery = (
  text: string,
  values: unknown[],
) => Promise<{ rows: readonly Record<string, unknown>[] }>;

/** Today in the time zone of the partner's workspace (YYYY-MM-DD) */
const partnerToday = async (
  query: LifecycleQuery,
  partnerId: string,
): Promise<string> => {
  const { rows } = await query(
    `SELECT s.timezone FROM partner p
       LEFT JOIN organization_settings s ON s.organization_id = p.organization_id
      WHERE p.id = $1`,
    [partnerId],
  );
  const timeZone = rows[0]?.timezone;

  return localDay(isTimeZone(timeZone) ? timeZone : null);
};

/**
 * Bring a partner's dates in line with their status: a removed partner
 * without an end date ends today (their last day of sales, never before they
 * started), and `paused_on` is set while paused and cleared with the pause
 * reason and its reminder otherwise, so a new pause gets its own reminder.
 * Changes nothing when the dates already agree. `day` is today in the
 * workspace's time zone when omitted
 */
export const applyPartnerLifecycle = async (
  query: LifecycleQuery,
  partnerId: string,
  day?: string,
): Promise<void> => {
  const today = day ?? (await partnerToday(query, partnerId));

  await query(
    `UPDATE partner SET
       paused_on = CASE WHEN status = 'paused' THEN coalesce(paused_on, $2::date) END,
       pause_reason = CASE WHEN status = 'paused' THEN pause_reason END,
       pause_reminder_sent_at = CASE WHEN status = 'paused' THEN pause_reminder_sent_at END,
       ended_on = CASE
         WHEN status = 'removed' AND ended_on IS NULL
           THEN greatest($2::date, started_on)
         ELSE ended_on
       END,
       updated_at = now()
     WHERE id = $1
       AND ((status = 'paused') <> (paused_on IS NOT NULL)
         OR (status <> 'paused' AND pause_reason IS NOT NULL)
         OR (status <> 'paused' AND pause_reminder_sent_at IS NOT NULL)
         OR (status = 'removed' AND ended_on IS NULL))`,
    [partnerId, today],
  );
};
