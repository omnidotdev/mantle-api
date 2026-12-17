/**
 * What follows a partner's status change, kept by the API so it holds
 * whichever client made the change: a removed partner earns on sales through
 * the removal day and none after, and a paused one's sales wait for review
 * from the first day of the pause
 */

/** Runs one statement, in whatever transaction the caller holds */
export type LifecycleQuery = (
  text: string,
  values: unknown[],
) => Promise<unknown>;

/** Today as a UTC date (YYYY-MM-DD) */
const today = () => new Date().toISOString().slice(0, 10);

/**
 * Bring a partner's dates in line with their status: a removed partner
 * without an end date ends today (their last day of sales, never before they
 * started), and `paused_on` is set while paused and cleared with the pause
 * reason otherwise. Changes nothing when the dates already agree
 */
export const applyPartnerLifecycle = async (
  query: LifecycleQuery,
  partnerId: string,
  day: string = today(),
): Promise<void> => {
  await query(
    `UPDATE partner SET
       paused_on = CASE WHEN status = 'paused' THEN coalesce(paused_on, $2::date) END,
       pause_reason = CASE WHEN status = 'paused' THEN pause_reason END,
       ended_on = CASE
         WHEN status = 'removed' AND ended_on IS NULL
           THEN greatest($2::date, started_on)
         ELSE ended_on
       END,
       updated_at = now()
     WHERE id = $1
       AND ((status = 'paused') <> (paused_on IS NOT NULL)
         OR (status <> 'paused' AND pause_reason IS NOT NULL)
         OR (status = 'removed' AND ended_on IS NULL))`,
    [partnerId, day],
  );
};
