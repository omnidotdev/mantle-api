/**
 * A partner's onboarding request as Signet reports it: the partner signed,
 * the whole request completed, or it was voided. Signet's events
 * (lib/partners/signetWebhook) and the hourly reconcile
 * (lib/partners/reconcileOnboarding) record each through these same updates,
 * so both paths land the same state. Each matches the document and its
 * workspace together and is idempotent: a repeat changes nothing
 */

import { sql } from "drizzle-orm";

import type { dbPool } from "lib/db/db";

/**
 * Whether the partner's onboarding document is still out for signing: Signet
 * has not completed it (a completed one carries its tax form link, or the
 * signed agreement)
 */
const UNSIGNED = sql`agreement_signed_on IS NULL
  AND coalesce(tax_form_url, '') NOT LIKE '%/documents/' || onboarding_document_id`;

/**
 * Record that the partner finished their part of an onboarding request (the
 * agreement and the W-9), so it waits for the owner's countersignature. Any
 * signature on the request means the partner has signed: they sign first,
 * and the owner's countersignature can only follow theirs. Only while the
 * request is still out; the first day recorded is kept. Returns whether a
 * partner matched
 */
export const recordPartnerSigned = async (
  db: typeof dbPool,
  organizationId: string,
  documentId: string,
  day: string,
): Promise<boolean> => {
  const result = await db.execute(
    sql`UPDATE partner
           SET onboarding_partner_signed_on = coalesce(onboarding_partner_signed_on, ${day}::date),
               updated_at = now()
         WHERE organization_id = ${organizationId}
           AND onboarding_document_id = ${documentId}
           AND ${UNSIGNED}
     RETURNING id`,
  );
  return result.rows.length > 0;
};

/**
 * Record a completed onboarding request: the agreement signed (by the partner
 * and countersigned by the owner) and the W-9 on file, on the day Signet
 * completed it. The W-9 is only on file once the whole request is complete,
 * since until then it can still be voided or declined. Matches the document and the
 * workspace together, so an event only touches the workspace it names.
 * Dates already recorded are kept, so a retried event changes nothing. The
 * first time, it also marks the partner's guide due to be emailed
 * (./guideEmail).
 * Returns whether a partner matched
 */
export const recordCompleted = async (
  db: typeof dbPool,
  organizationId: string,
  documentId: string,
  day: string,
  appUrl: string | undefined,
): Promise<boolean> => {
  const url = appUrl
    ? `${appUrl.replace(/\/+$/, "")}/documents/${encodeURIComponent(documentId)}`
    : null;
  const result = await db.execute(
    sql`UPDATE partner
           SET guide_due_on = CASE WHEN agreement_signed_on IS NULL
                 THEN ${day}::date ELSE guide_due_on END,
               agreement_signed_on = coalesce(agreement_signed_on, ${day}::date),
               tax_form_status = 'received',
               tax_form_received_on = coalesce(tax_form_received_on, ${day}::date),
               tax_form_url = coalesce(${url}, tax_form_url),
               updated_at = now()
         WHERE organization_id = ${organizationId}
           AND onboarding_document_id = ${documentId}
     RETURNING id`,
  );
  return result.rows.length > 0;
};

/**
 * Reopen a partner's onboarding after Signet voided an unsigned request
 * (voided, declined, revised, deleted or expired): the request and the
 * agreement sent with it are cleared, and a W-9 only requested goes back to
 * missing. A request that was signed stays signed. Returns whether a partner
 * matched
 */
export const recordVoided = async (
  db: typeof dbPool,
  organizationId: string,
  documentId: string,
): Promise<boolean> => {
  const result = await db.execute(
    sql`UPDATE partner
           SET onboarding_document_id = NULL,
               onboarding_sent_on = NULL,
               onboarding_partner_signed_on = NULL,
               onboarding_request_key = NULL,
               agreement_text = NULL,
               agreement_sha256 = NULL,
               agreement_version = NULL,
               agreement_terms_version = NULL,
               agreement_sent_at = NULL,
               tax_form_status = CASE WHEN tax_form_status = 'requested'
                 THEN 'missing' ELSE tax_form_status END,
               updated_at = now()
         WHERE organization_id = ${organizationId}
           AND onboarding_document_id = ${documentId}
           AND ${UNSIGNED}
     RETURNING id`,
  );
  return result.rows.length > 0;
};
