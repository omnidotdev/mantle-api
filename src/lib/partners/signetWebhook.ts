import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import {
  SIGNET_APP_URL,
  SIGNET_EVENTS_WEBHOOK_SECRET,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import {
  recordCompleted,
  recordPartnerSigned,
  recordVoided,
} from "./onboardingState";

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

/** When an event happened, or now when it carries no usable time */
const eventTime = (time: unknown): Date => {
  const parsed = typeof time === "string" ? new Date(time) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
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
 * Days are recorded in the workspace's time zone, on the day the event
 * happened there.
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
        let matched: boolean;
        if (event.type === "signet.document.voided") {
          matched = await recordVoided(
            db,
            data.organizationId,
            data.documentId,
          );
        } else {
          // The day it happened in the workspace's time zone
          const day = await workspaceDay(
            db,
            data.organizationId,
            eventTime(event.time),
          );
          matched =
            event.type === "signet.signature.completed"
              ? await recordPartnerSigned(
                  db,
                  data.organizationId,
                  data.documentId,
                  day,
                )
              : await recordCompleted(
                  db,
                  data.organizationId,
                  data.documentId,
                  day,
                  appUrl,
                );
        }
        if (matched)
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Signet events] ${event.type} recorded for document ${data.documentId}`,
          );
      } catch (err) {
        console.error(
          "[Signet events] failed to record a partner onboarding event:",
          describeError(err),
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
