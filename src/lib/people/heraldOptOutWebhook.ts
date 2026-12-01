import { createHmac, timingSafeEqual } from "node:crypto";

import { sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { HERALD_EVENTS_WEBHOOK_SECRET } from "lib/config/env.config";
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
interface HeraldEvent {
  type?: unknown;
  data?: Record<string, unknown>;
}

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * Withdraw the email consent of the person a Mantle-backed Herald audience
 * mailed. Matches on the workspace and the person id together, so an event can
 * only touch the workspace it names. Returns whether consent changed (false
 * when already withdrawn or the person is gone)
 */
const withdrawEmailConsent = async (
  db: typeof dbPool,
  organizationId: string,
  personId: string,
): Promise<boolean> => {
  const result = await db.execute(
    sql`UPDATE person
           SET email_consent = false, updated_at = now()
         WHERE organization_id = ${organizationId}
           AND id::text = ${personId}
           AND email_consent
     RETURNING id`,
  );
  return result.rows.length > 0;
};

interface HeraldOptOutWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs Herald events with, defaults to
   * HERALD_EVENTS_WEBHOOK_SECRET. When unset every request is refused (fail
   * closed)
   */
  webhookSecret?: string;
}

/**
 * `POST /webhooks/herald-events`: Herald's ecosystem events, delivered by
 * Vortex as HMAC-signed CloudEvents (envelope mode, `x-vortex-signature`, hex
 * HMAC-SHA256 of the raw body).
 *
 * Handles `herald.contact.unsubscribed` from a Mantle-backed audience
 * (`audienceSource: "mantle"`): the person (`externalId`) in the workspace
 * (`organizationId`) stops consenting to email, so every Mantle-backed audience
 * leaves them out from then on. Opt-outs from Herald's own audiences are not
 * Mantle people and are acked without effect, as is every other event.
 *
 * Nothing is announced back to Herald, so an opt-out cannot loop. Herald keeps
 * its own suppression for the address regardless.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body a
 * 400, and a failed update a 500 so Vortex retries it (the update is
 * idempotent). Never logs the event body, which carries an email address
 */
export const createHeraldOptOutWebhook = ({
  db = dbPool,
  webhookSecret = HERALD_EVENTS_WEBHOOK_SECRET,
}: HeraldOptOutWebhookDeps = {}) =>
  new Elysia({ name: "herald-opt-out-webhook" }).post(
    "/webhooks/herald-events",
    async ({ request, headers, set }) => {
      const rawBody = await request.text();
      const signature = headers["x-vortex-signature"];

      if (!webhookSecret) {
        console.warn(
          "HERALD_EVENTS_WEBHOOK_SECRET not set, rejecting unverifiable Herald event",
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

      let event: HeraldEvent;
      try {
        event = JSON.parse(rawBody);
      } catch {
        set.status = 400;
        return { error: "Invalid JSON" };
      }

      const data = event.data ?? {};
      if (
        event.type !== "herald.contact.unsubscribed" ||
        data.audienceSource !== "mantle" ||
        !nonEmptyString(data.organizationId) ||
        !nonEmptyString(data.externalId)
      ) {
        return { received: true };
      }

      try {
        const withdrawn = await withdrawEmailConsent(
          db,
          data.organizationId,
          data.externalId,
        );
        // biome-ignore lint/suspicious/noConsole: webhook observability
        console.log(
          `[Herald events] unsubscribe for person ${data.externalId}: ${withdrawn ? "consent withdrawn" : "no change"}`,
        );
      } catch (err) {
        console.error(
          "[Herald events] failed to withdraw email consent:",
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

const heraldOptOutWebhook = createHeraldOptOutWebhook();

export default heraldOptOutWebhook;
