/**
 * The Partners module's scheduled jobs, so the owner's only routine work is
 * importing Etsy's Orders export and recording payments: commissions past
 * their hold are approved every day, in every workspace with Partners on,
 * and each such workspace's owner gets a digest at the start of the month
 * and a reminder when a partner's pause reaches 25 days (./pauseReminder).
 * A default commission rate that took effect raises the program's terms
 * version when partners hold the agreement it changes.
 * Each workspace's day is its own, in its time zone. Every hour, onboarding
 * requests still out are reconciled with Signet, so a missed event never
 * leaves an agreement unsigned in Mantle, partners whose agreement was just
 * signed are emailed their guide (./guideEmail), owners are emailed who waits
 * for review (./applicationEmail), and refunds and chargebacks kept
 * for a sale that never arrived, and Omni invoices kept for a referral that
 * never arrived, are pruned once they expire
 */

import { sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import { isTimeZone, localDay } from "lib/time/localDay";
import { sendApplicationAlerts } from "./applicationEmail";
import { sendDueGuides } from "./guideEmail";
import { emitCommissionEvents } from "./ledger";
import { sendOwnerDigest } from "./notify";
import { sendPauseReminders } from "./pauseReminder";
import { approveCommissions } from "./payouts";
import { prunePendingAdjustments } from "./pendingStore";
import { reconcileOnboarding } from "./reconcileOnboarding";
import { followDefaultRates } from "./termsVersion";
import { pruneUnreferredInvoices } from "./unreferredStore";

import type { ChannelDb } from "lib/channels/store";

/** How often the scheduler checks whether a new day started */
const TICK_MS = 60 * 60 * 1000;

/** Wait after boot before the first run, so startup stays light */
const FIRST_RUN_MS = 60 * 1000;

/** A workspace with Partners on: its time zone (null for UTC) and its programs */
interface PartnerWorkspace {
  organizationId: string;
  timeZone: string | null;
  programIds: string[];
}

/** Every workspace with Partners on, with its partner programs */
const workspacesWithPartnersOn = async (
  db: ChannelDb,
): Promise<PartnerWorkspace[]> => {
  const result = await db.execute(
    sql`SELECT p.organization_id, p.id, s.timezone
          FROM partner_program p
          JOIN organization_settings s ON s.organization_id = p.organization_id
         WHERE 'partners' = ANY (s.enabled_modules)
         ORDER BY p.organization_id, p.created_at`,
  );

  const workspaces = new Map<string, PartnerWorkspace>();
  for (const row of result.rows) {
    const organizationId = String(row.organization_id);
    const workspace = workspaces.get(organizationId) ?? {
      organizationId,
      timeZone: isTimeZone(row.timezone) ? row.timezone : null,
      programIds: [],
    };
    workspace.programIds.push(String(row.id));
    workspaces.set(organizationId, workspace);
  }

  return [...workspaces.values()];
};

/**
 * Approve a workspace's commissions past their hold as of `day`, emitting
 * the approval events. A failing program is logged and skipped. Returns how
 * many were approved
 */
const approveWorkspace = async (
  db: ChannelDb,
  { organizationId, programIds }: PartnerWorkspace,
  day: string,
): Promise<number> => {
  let approved = 0;

  for (const programId of programIds) {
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
        `[partners] ${organizationId}: approving commissions failed (${describeError(err)})`,
      );
    }
  }

  return approved;
};

/**
 * Approve every program's commissions past their hold as of `day`, or as of
 * each workspace's own today (in its time zone) when omitted, emitting the
 * approval events. Idempotent, so every replica may run it; a failing
 * program is logged and skipped. Returns how many were approved
 */
export const approveDueCommissions = async (
  db: ChannelDb,
  day?: string,
): Promise<number> => {
  let approved = 0;

  for (const workspace of await workspacesWithPartnersOn(db))
    approved += await approveWorkspace(
      db,
      workspace,
      day ?? localDay(workspace.timeZone),
    );

  return approved;
};

let running = false;

/** The last day the daily jobs ran for each workspace, in its time zone */
const lastRunDays = new Map<string, string>();

/**
 * Reconcile onboarding with Signet on every check, then run the day's jobs
 * once per day of each workspace, in its time zone; never throws
 */
const tick = async () => {
  if (running) return;
  running = true;

  try {
    await reconcileOnboarding(dbPool);
  } catch (err) {
    console.warn(
      `[partners] onboarding reconcile failed (${describeError(err)})`,
    );
  }

  try {
    await sendDueGuides(dbPool);
  } catch (err) {
    console.warn(
      `[partners] sending partner guides failed (${describeError(err)})`,
    );
  }

  try {
    await sendApplicationAlerts(dbPool);
  } catch (err) {
    console.warn(
      `[partners] emailing applications to review failed (${describeError(err)})`,
    );
  }

  try {
    await prunePendingAdjustments(dbPool);
  } catch (err) {
    console.warn(
      `[partners] pruning kept refunds failed (${describeError(err)})`,
    );
  }

  try {
    await pruneUnreferredInvoices(dbPool);
  } catch (err) {
    console.warn(
      `[partners] pruning kept invoices failed (${describeError(err)})`,
    );
  }

  try {
    const at = new Date();

    for (const workspace of await workspacesWithPartnersOn(dbPool)) {
      const day = localDay(workspace.timeZone, at);
      if (lastRunDays.get(workspace.organizationId) === day) continue;

      try {
        await approveWorkspace(dbPool, workspace, day);
        // A default rate scheduled for today changes the agreement from today
        await followDefaultRates(
          async (text, values) =>
            (await dbPool.$client.query(text, values)).rows,
          workspace.organizationId,
        );
        await sendOwnerDigest(dbPool, workspace.organizationId, day);
        await sendPauseReminders(dbPool, workspace.organizationId, day);
        lastRunDays.set(workspace.organizationId, day);
      } catch (err) {
        console.warn(
          `[partners] ${workspace.organizationId}: daily jobs failed (${describeError(err)})`,
        );
      }
    }
  } catch (err) {
    console.warn(`[partners] daily jobs failed (${describeError(err)})`);
  } finally {
    running = false;
  }
};

/**
 * Run the Partners module's jobs for as long as the server runs: a minute
 * after boot, then every hour (the daily ones on the first check of each new
 * day in each workspace's time zone)
 */
export const startPartnerScheduler = () => {
  setTimeout(tick, FIRST_RUN_MS).unref?.();
  const timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  return timer;
};
