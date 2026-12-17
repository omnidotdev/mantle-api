/**
 * The Partners module's scheduled jobs, so the owner's only routine work is
 * importing Etsy's Orders export and recording payments: commissions past
 * their hold are approved every day, in every workspace with Partners on,
 * and each such workspace's owner gets a digest at the start of the month.
 * Every hour, onboarding requests still out are reconciled with Signet, so a
 * missed event never leaves an agreement unsigned in Mantle
 */

import { sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import { emitCommissionEvents } from "./ledger";
import { sendOwnerDigests } from "./notify";
import { approveCommissions } from "./payouts";
import { reconcileOnboarding } from "./reconcileOnboarding";

import type { ChannelDb } from "lib/channels/store";

/** How often the scheduler checks whether a new day started */
const TICK_MS = 60 * 60 * 1000;

/** Wait after boot before the first run, so startup stays light */
const FIRST_RUN_MS = 60 * 1000;

/** Today as a UTC date (YYYY-MM-DD) */
const today = () => new Date().toISOString().slice(0, 10);

/** Every partner program in a workspace with Partners on */
const programsWithPartnersOn = async (
  db: ChannelDb,
): Promise<{ organizationId: string; programId: string }[]> => {
  const result = await db.execute(
    sql`SELECT p.organization_id, p.id
          FROM partner_program p
          JOIN organization_settings s ON s.organization_id = p.organization_id
         WHERE 'partners' = ANY (s.enabled_modules)
         ORDER BY p.organization_id, p.created_at`,
  );

  return result.rows.map((row) => ({
    organizationId: String(row.organization_id),
    programId: String(row.id),
  }));
};

/**
 * Approve every program's commissions past their hold as of `day`, emitting
 * the approval events. Idempotent, so every replica may run it; a failing
 * program is logged and skipped. Returns how many were approved
 */
export const approveDueCommissions = async (
  db: ChannelDb,
  day: string = today(),
): Promise<number> => {
  let approved = 0;

  for (const { organizationId, programId } of await programsWithPartnersOn(
    db,
  )) {
    try {
      const { result, events } = await approveCommissions(db, {
        organizationId,
        programId,
        asOf: day,
      });
      emitCommissionEvents(events);
      approved += result.approvedCount;

      if (result.approvedCount > 0)
        // biome-ignore lint/suspicious/noConsole: background job observability
        console.log(
          `[partners] ${organizationId}: approved ${result.approvedCount} commissions`,
        );
    } catch (err) {
      console.warn(
        `[partners] ${organizationId}: approving commissions failed (${err instanceof Error ? err.message : "unknown error"})`,
      );
    }
  }

  return approved;
};

let running = false;
let lastRunDay: string | null = null;

/**
 * Reconcile onboarding with Signet on every check, then run the day's jobs
 * once per UTC day; never throws
 */
const tick = async () => {
  if (running) return;
  running = true;

  try {
    await reconcileOnboarding(dbPool);
  } catch (err) {
    console.warn(
      `[partners] onboarding reconcile failed (${err instanceof Error ? err.message : "unknown error"})`,
    );
  }

  const day = today();
  try {
    if (day !== lastRunDay) {
      await approveDueCommissions(dbPool, day);
      await sendOwnerDigests(dbPool, day);
      lastRunDay = day;
    }
  } catch (err) {
    console.warn(
      `[partners] daily jobs failed (${err instanceof Error ? err.message : "unknown error"})`,
    );
  } finally {
    running = false;
  }
};

/**
 * Run the Partners module's jobs for as long as the server runs: a minute
 * after boot, then every hour (the daily ones on the first check of each new
 * UTC day)
 */
export const startPartnerScheduler = () => {
  setTimeout(tick, FIRST_RUN_MS).unref?.();
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  return timer;
};
