/**
 * Catch up on Signet events Mantle missed. Signet's events reach Mantle
 * through Vortex, which gives up on a delivery after a short while, so a lost
 * `signet.document.completed` would leave a partner's agreement unsigned (and
 * their payouts locked) for good. Every hour this asks Signet, with Mantle's
 * integration key alone, how each onboarding request still out is doing, and
 * records what changed through the same updates the webhook uses
 * (lib/partners/onboardingState), so both paths land the same state and a
 * repeat changes nothing.
 *
 * It also finds the document of a send Signet never confirmed (it timed out
 * or failed in transit) by the send's idempotency key, so the request is
 * tracked even when the owner never retries. Nothing is ever sent from here,
 * and a Signet that cannot be reached is logged and tried again next hour
 */

import { sql } from "drizzle-orm";

import { SIGNET_APP_URL } from "lib/config/env.config";
import describeError from "lib/logging/describeError";
import {
  SignetError,
  findSignetDocumentByIdempotencyKey,
  getSignetDocumentStatus,
  signetConfig,
} from "lib/signet/client";
import { localDay } from "lib/time/localDay";
import { workspaceTimeZones } from "lib/time/workspaceTimeZone";
import {
  recordCompleted,
  recordPartnerSigned,
  recordVoided,
} from "./onboardingState";

import type { dbPool } from "lib/db/db";
import type { SignetConfig, SignetDocumentStatus } from "lib/signet/client";

type Db = typeof dbPool;

/** Most requests looked at in one run, so a run stays short */
const BATCH = 200;

/** A send claimed this recently may still be waiting on Signet's answer */
const CLAIM_SECONDS = 120;

/** How long Signet keeps an idempotency key; an unfound key older is dropped */
const KEY_WINDOW_HOURS = 24;

/** Statuses of a request that stopped accepting signatures unsigned */
const ENDED = new Set(["voided", "expired"]);

/** The day of `iso` (now when absent) in `timeZone`, UTC when null */
const dayOf = (
  timeZone: string | null,
  iso: string | null | undefined,
): string => localDay(timeZone, iso ? new Date(iso) : new Date());

interface ReconcileDeps {
  config?: SignetConfig | null;
  appUrl?: string;
  getStatus?: typeof getSignetDocumentStatus;
  findByKey?: typeof findSignetDocumentByIdempotencyKey;
}

export interface ReconcileResult {
  /** Requests whose state changed to match Signet */
  reconciled: number;
  /** Requests Signet could not answer for */
  failed: number;
}

/**
 * Record what Signet says of one request, through the webhook's updates,
 * skipping what Mantle already holds. Returns which changes applied, empty
 * when it was already up to date
 */
const applyStatus = async (
  db: Db,
  organizationId: string,
  timeZone: string | null,
  status: SignetDocumentStatus,
  appUrl: string | undefined,
  partnerSignedRecorded: boolean,
): Promise<string[]> => {
  const applied: string[] = [];
  const { documentId } = status;

  // the partner signs first; any signature means they finished their part
  const firstSigned = status.signers
    .filter((s) => s.status === "signed")
    .map((s) => s.signedAt)
    .sort()[0];
  const anySigned = status.signers.some((s) => s.status === "signed");

  if (ENDED.has(status.status)) {
    if (await recordVoided(db, organizationId, documentId))
      applied.push(`signet.document.voided (${status.status})`);
    return applied;
  }

  if (
    anySigned &&
    !partnerSignedRecorded &&
    (await recordPartnerSigned(
      db,
      organizationId,
      documentId,
      dayOf(timeZone, firstSigned),
    ))
  )
    applied.push("signet.signature.completed");

  if (
    status.status === "completed" &&
    (await recordCompleted(
      db,
      organizationId,
      documentId,
      dayOf(timeZone, status.completedAt),
      appUrl,
    ))
  )
    applied.push("signet.document.completed");

  return applied;
};

/**
 * Track the document of a send Signet never confirmed, found by its
 * idempotency key. One still out is recorded as the partner's request; one
 * already voided, or a key Signet no longer knows after its window, frees
 * the partner to be sent onboarding again. Days are the workspace's, in
 * `timeZone` (UTC when null). Returns what changed
 */
const adoptUnconfirmed = async (
  db: Db,
  config: SignetConfig,
  findByKey: typeof findSignetDocumentByIdempotencyKey,
  row: { id: string; organization_id: string; onboarding_request_key: string },
  timeZone: string | null,
): Promise<string | null> => {
  const found = await findByKey(
    config,
    row.organization_id,
    row.onboarding_request_key,
  );

  const unclaimed = sql`id = ${row.id}
    AND onboarding_document_id IS NULL
    AND onboarding_request_key = ${row.onboarding_request_key}
    AND NOT (onboarding_sent_on IS NOT NULL
      AND updated_at > now() - make_interval(secs => ${CLAIM_SECONDS}))`;

  if (found && !ENDED.has(found.status)) {
    const adopted = await db.execute(
      sql`UPDATE partner
             SET onboarding_document_id = ${found.documentId},
                 onboarding_request_key = NULL,
                 onboarding_sent_on = coalesce(onboarding_sent_on,
                   (agreement_sent_at AT TIME ZONE ${timeZone ?? "UTC"}::text)::date,
                   ${localDay(timeZone)}::date),
                 tax_form_status = CASE WHEN tax_form_status = 'received'
                   THEN 'received' ELSE 'requested' END,
                 updated_at = now()
           WHERE ${unclaimed}
       RETURNING id`,
    );
    return adopted.rows.length
      ? `unconfirmed send found as document ${found.documentId}`
      : null;
  }

  const forget = found
    ? sql`TRUE`
    : sql`agreement_sent_at < now() - make_interval(hours => ${KEY_WINDOW_HOURS})`;
  const cleared = await db.execute(
    sql`UPDATE partner
           SET onboarding_request_key = NULL,
               onboarding_sent_on = NULL,
               agreement_text = NULL,
               agreement_sha256 = NULL,
               agreement_version = NULL,
               agreement_terms_version = NULL,
               agreement_sent_at = NULL,
               updated_at = now()
         WHERE ${unclaimed} AND ${forget}
     RETURNING id`,
  );
  return cleared.rows.length
    ? found
      ? `unconfirmed send found already ${found.status}`
      : "unconfirmed send never reached Signet"
    : null;
};

/** A Signet refusal by its status and code, anything else by what it is */
const describeFailure = (err: unknown): string =>
  err instanceof SignetError ? `${err.status} ${err.code}` : describeError(err);

/**
 * Bring every onboarding request still out in line with Signet. Never
 * throws: a request Signet cannot answer for is logged and skipped. Without
 * Signet configured it does nothing
 */
export const reconcileOnboarding = async (
  db: Db,
  {
    config = signetConfig(),
    appUrl = SIGNET_APP_URL,
    getStatus = getSignetDocumentStatus,
    findByKey = findSignetDocumentByIdempotencyKey,
  }: ReconcileDeps = {},
): Promise<ReconcileResult> => {
  const result: ReconcileResult = { reconciled: 0, failed: 0 };
  if (!config) return result;

  let outstanding: Record<string, unknown>[];
  let unconfirmed: Record<string, unknown>[];
  let zones: Map<string, string | null>;
  try {
    outstanding = (
      await db.execute(
        sql`SELECT id, organization_id, onboarding_document_id,
                   onboarding_partner_signed_on IS NOT NULL AS partner_signed
              FROM partner
             WHERE onboarding_document_id IS NOT NULL
               AND agreement_signed_on IS NULL
               AND coalesce(tax_form_url, '') NOT LIKE '%/documents/' || onboarding_document_id
             ORDER BY updated_at
             LIMIT ${BATCH}`,
      )
    ).rows as Record<string, unknown>[];
    unconfirmed = (
      await db.execute(
        sql`SELECT id, organization_id, onboarding_request_key
              FROM partner
             WHERE onboarding_request_key IS NOT NULL
               AND onboarding_document_id IS NULL
               AND agreement_signed_on IS NULL
               AND NOT (onboarding_sent_on IS NOT NULL
                 AND updated_at > now() - make_interval(secs => ${CLAIM_SECONDS}))
             ORDER BY updated_at
             LIMIT ${BATCH}`,
      )
    ).rows as Record<string, unknown>[];
    // Every workspace's time zone in one read, for the days recorded
    zones = await workspaceTimeZones(
      db,
      [...outstanding, ...unconfirmed].map((row) =>
        String(row.organization_id),
      ),
    );
  } catch (err) {
    console.warn(
      `[partners] onboarding reconcile could not read partners (${describeFailure(err)})`,
    );
    return result;
  }

  for (const row of unconfirmed) {
    const partner = {
      id: String(row.id),
      organization_id: String(row.organization_id),
      onboarding_request_key: String(row.onboarding_request_key),
    };
    try {
      const change = await adoptUnconfirmed(
        db,
        config,
        findByKey,
        partner,
        zones.get(partner.organization_id) ?? null,
      );
      if (change) {
        result.reconciled++;
        console.warn(
          `[partners] ${partner.organization_id}: reconciled onboarding for partner ${partner.id} with Signet (${change})`,
        );
      }
    } catch (err) {
      result.failed++;
      console.warn(
        `[partners] ${partner.organization_id}: onboarding reconcile for partner ${partner.id} failed (${describeFailure(err)})`,
      );
    }
  }

  for (const row of outstanding) {
    const partnerId = String(row.id);
    const organizationId = String(row.organization_id);
    const documentId = String(row.onboarding_document_id);
    try {
      const status = await getStatus(config, organizationId, documentId);
      // a document Signet does not hold (or a Signet too old to say) is left
      // as it is; only its own events or the owner change it
      if (!status) continue;
      const applied = await applyStatus(
        db,
        organizationId,
        zones.get(organizationId) ?? null,
        status,
        appUrl,
        row.partner_signed === true,
      );
      if (applied.length) {
        result.reconciled++;
        console.warn(
          `[partners] ${organizationId}: reconciled onboarding for partner ${partnerId} with Signet (missed ${applied.join(", ")} for document ${documentId})`,
        );
      }
    } catch (err) {
      result.failed++;
      console.warn(
        `[partners] ${organizationId}: onboarding reconcile for partner ${partnerId} failed (${describeFailure(err)})`,
      );
    }
  }

  return result;
};
