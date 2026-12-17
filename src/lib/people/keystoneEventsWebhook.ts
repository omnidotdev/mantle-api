import { Elysia, t } from "elysia";

import { KEYSTONE_EVENTS_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { addKeystonePerson } from "lib/people/keystonePeople";
import {
  eventTime,
  nonEmptyString,
  readVortexEvent,
} from "lib/vortex/signedEvent";

import type { resolveLimits } from "lib/entitlements";

/** A plausible address; Keystone checked it already, this is defense in depth */
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** Longest value kept per detail, matching what Keystone sends */
const LIMITS = {
  email: 254,
  name: 200,
  phone: 40,
  company: 200,
  message: 2000,
  siteName: 200,
  formName: 48,
} as const;

/** A trimmed string cut to `max`, or undefined when it is not a non-empty string */
const text = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
};

interface KeystoneEventsWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs Keystone events with, defaults to
   * KEYSTONE_EVENTS_WEBHOOK_SECRET. When unset every request is refused (fail
   * closed)
   */
  webhookSecret?: string;
  /** The workspace's plan limits, defaults to the billing lookup */
  limitsFor?: typeof resolveLimits;
}

/**
 * `POST /webhooks/keystone-events`: Keystone's ecosystem events, delivered by
 * Vortex as HMAC-signed CloudEvents (envelope mode, `x-vortex-signature`, hex
 * HMAC-SHA256 of the raw body), as for Herald's (see heraldOptOutWebhook).
 *
 * Handles `keystone.form.submitted`: a visitor sent a form on one of the
 * workspace's live Keystone sites. When the workspace turned on adding form
 * senders to its contacts, the sender (by email) is added or merged, tagged
 * `website`, with the site, form and message recorded on them and no email
 * consent (see addKeystonePerson). A submission without an email address, and
 * every other event, is acked without effect.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body a
 * 400, and a failed write a 500 so Vortex retries it (keyed on the
 * submission, so a retry adds nothing twice). Never logs the event body, which
 * carries the visitor's details
 */
export const createKeystoneEventsWebhook = ({
  db = dbPool,
  webhookSecret = KEYSTONE_EVENTS_WEBHOOK_SECRET,
  limitsFor,
}: KeystoneEventsWebhookDeps = {}) =>
  new Elysia({ name: "keystone-events-webhook" }).post(
    "/webhooks/keystone-events",
    async ({ request, headers, set }) => {
      const read = readVortexEvent(
        await request.text(),
        headers["x-vortex-signature"],
        webhookSecret,
        "KEYSTONE_EVENTS_WEBHOOK_SECRET",
      );
      if (!read.ok) {
        set.status = read.status;
        return { error: read.error };
      }

      const { event } = read;
      const data = event.data ?? {};
      const contact =
        typeof data.contact === "object" && data.contact !== null
          ? (data.contact as Record<string, unknown>)
          : {};
      const email = text(contact.email, LIMITS.email)?.toLowerCase();

      if (
        event.type !== "keystone.form.submitted" ||
        !nonEmptyString(data.organizationId) ||
        !nonEmptyString(data.submissionId) ||
        !email ||
        !EMAIL.test(email)
      ) {
        return { received: true };
      }

      try {
        const outcome = await addKeystonePerson(
          {
            organizationId: data.organizationId,
            kind: "form",
            email,
            name: text(contact.name, LIMITS.name),
            phone: text(contact.phone, LIMITS.phone),
            company: text(contact.company, LIMITS.company),
            message: text(contact.message, LIMITS.message),
            siteId: text(data.siteId, 64),
            siteName: text(data.siteName, LIMITS.siteName),
            formName: text(data.formName, LIMITS.formName),
            occurredAt: eventTime(data.submittedAt ?? event.time),
            dedupeKey: `keystone.form:${data.submissionId}`,
          },
          db,
          limitsFor ? { limitsFor } : {},
        );
        // biome-ignore lint/suspicious/noConsole: webhook observability
        console.log(
          `[Keystone events] form sender in ${data.organizationId}: ${outcome}`,
        );
      } catch (err) {
        console.error(
          "[Keystone events] failed to add form sender:",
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

const keystoneEventsWebhook = createKeystoneEventsWebhook();

export default keystoneEventsWebhook;
