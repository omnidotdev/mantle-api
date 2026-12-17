import { createHmac, timingSafeEqual } from "node:crypto";

import { sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import {
  SIGNET_APP_URL,
  SIGNET_EVENTS_WEBHOOK_SECRET,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";

/** Constant-time check of a hex HMAC-SHA256 signature over the raw body */
const verifySignature = (
  rawBody: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
    const a = Buffer.from(signature, "hex");
    const b = Buffer.from(expected, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
};

/** A CloudEvent as Vortex delivers it in envelope mode */
interface SignetEvent {
  type?: unknown;
  time?: unknown;
  data?: Record<string, unknown>;
}

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** The UTC day an event happened, or today when it carries no usable time */
const eventDay = (time: unknown): string => {
  const parsed = typeof time === "string" ? new Date(time) : null;
  return (parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date())
    .toISOString()
    .slice(0, 10);
};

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
const recordPartnerSigned = async (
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
 * Dates already recorded are kept, so a retried event changes nothing.
 * Returns whether a partner matched
 */
const recordCompleted = async (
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
           SET agreement_signed_on = coalesce(agreement_signed_on, ${day}::date),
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
 * (voided, declined, revised, deleted or expired): the request is cleared,
 * and a W-9 only requested goes back to missing. A request that was signed
 * stays signed. Returns whether a partner matched
 */
const recordVoided = async (
  db: typeof dbPool,
  organizationId: string,
  documentId: string,
): Promise<boolean> => {
  const result = await db.execute(
    sql`UPDATE partner
           SET onboarding_document_id = NULL,
               onboarding_sent_on = NULL,
               onboarding_partner_signed_on = NULL,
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

interface SignetWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs Signet events with, defaults to
   * SIGNET_EVENTS_WEBHOOK_SECRET. When unset every request is refused (fail
   * closed)
   */
  webhookSecret?: string;
  /** Signet's web app, for the signed form's link; defaults to SIGNET_APP_URL */
  appUrl?: string;
}

/**
 * `POST /webhooks/signet`: Signet's document events, delivered by Vortex as
 * HMAC-signed CloudEvents (envelope mode, `x-vortex-signature`, hex
 * HMAC-SHA256 of the raw body).
 *
 * `signet.signature.completed` for a partner's onboarding document (matched
 * on the document and its workspace) records that the partner finished their
 * part, so it waits for the owner's countersignature.
 * `signet.document.completed` for one records the partner agreement as
 * signed and the W-9 as received, with a link to the signed document in
 * Signet.
 * `signet.document.voided` for one still out for signing clears it, so an
 * owner can send onboarding again. Every other event, or a document no
 * partner holds, is acked without effect. Events never carry form values,
 * and nothing is sent from here.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body a
 * 400, and a failed update a 500 so Vortex retries it (every update is
 * idempotent)
 */
export const createSignetWebhook = ({
  db = dbPool,
  webhookSecret = SIGNET_EVENTS_WEBHOOK_SECRET,
  appUrl = SIGNET_APP_URL,
}: SignetWebhookDeps = {}) =>
  new Elysia({ name: "signet-webhook" }).post(
    "/webhooks/signet",
    async ({ request, headers, set }) => {
      const rawBody = await request.text();
      const signature = headers["x-vortex-signature"];

      if (!webhookSecret) {
        console.warn(
          "SIGNET_EVENTS_WEBHOOK_SECRET not set, rejecting unverifiable Signet event",
        );
        set.status = 503;
        return { error: "Webhook secret not configured" };
      }
      if (!signature) {
        set.status = 401;
        return { error: "Missing signature" };
      }
      if (!verifySignature(rawBody, signature, webhookSecret)) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      let event: SignetEvent;
      try {
        event = JSON.parse(rawBody);
      } catch {
        set.status = 400;
        return { error: "Invalid JSON" };
      }

      const data = event.data ?? {};
      if (
        (event.type !== "signet.signature.completed" &&
          event.type !== "signet.document.completed" &&
          event.type !== "signet.document.voided") ||
        !nonEmptyString(data.organizationId) ||
        !nonEmptyString(data.documentId)
      ) {
        return { received: true };
      }

      try {
        const matched =
          event.type === "signet.signature.completed"
            ? await recordPartnerSigned(
                db,
                data.organizationId,
                data.documentId,
                eventDay(event.time),
              )
            : event.type === "signet.document.completed"
              ? await recordCompleted(
                  db,
                  data.organizationId,
                  data.documentId,
                  eventDay(event.time),
                  appUrl,
                )
              : await recordVoided(db, data.organizationId, data.documentId);
        if (matched)
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Signet events] ${event.type} recorded for document ${data.documentId}`,
          );
      } catch (err) {
        console.error(
          "[Signet events] failed to record a partner onboarding event:",
          err instanceof Error ? err.message : "unknown error",
        );
        set.status = 500;
        return { error: "Internal Server Error" };
      }

      return { received: true };
    },
    {
      headers: t.Object({
        "x-vortex-signature": t.Optional(t.String()),
      }),
    },
  );

const signetWebhook = createSignetWebhook();

export default signetWebhook;
