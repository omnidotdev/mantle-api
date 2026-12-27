import { Elysia, t } from "elysia";

import { KEYSTONE_EVENTS_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { readFormSubmission } from "lib/keystone/formSubmissions";
import describeError from "lib/logging/describeError";
import { addProductPerson } from "lib/people/productPeople";
import { eventTime, readVortexEvent } from "lib/vortex/signedEvent";

import type { resolveLimits } from "lib/entitlements";
import type { ReadFormSubmission } from "lib/keystone/formSubmissions";

/** Longest id or name kept from the event */
const MAX_ID = 128;
const MAX_FORM_NAME = 64;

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
  /** Reads a submission from Keystone, defaults to the configured API */
  readSubmission?: ReadFormSubmission;
}

/**
 * `POST /webhooks/keystone-events`: Keystone's ecosystem events, delivered by
 * Vortex as HMAC-signed CloudEvents (envelope mode, `x-vortex-signature`, hex
 * HMAC-SHA256 of the raw body), as for Herald's (see heraldOptOutWebhook).
 *
 * Handles `keystone.form.submitted`: a visitor sent a form on one of the
 * workspace's live Keystone sites. The event carries ids only. When the
 * workspace turned on adding form senders to its contacts, the sender's
 * details are read from the site's inbox in Keystone and the sender (by email)
 * is added or merged, tagged `website`, with a reference to the submission and
 * no email consent (see addProductPerson). Otherwise nothing is read. A
 * submission deleted before it is read, one without an email address, and
 * every other event are acked without effect.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body a
 * 400, and a failed write or Keystone read a 500 so Vortex retries it (keyed
 * on the submission, so a retry adds nothing twice). Never logs the sender's
 * details
 */
export const createKeystoneEventsWebhook = ({
  db = dbPool,
  webhookSecret = KEYSTONE_EVENTS_WEBHOOK_SECRET,
  limitsFor,
  readSubmission = readFormSubmission,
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
      const organizationId = text(data.organizationId, MAX_ID);
      const submissionId = text(data.submissionId, MAX_ID);

      if (
        event.type !== "keystone.form.submitted" ||
        !organizationId ||
        !submissionId
      ) {
        return { received: true };
      }

      try {
        const outcome = await addProductPerson(
          {
            organizationId,
            source: "keystone.form",
            eventKey: `keystone.form:${submissionId}`,
            sourceId: submissionId,
            siteId: text(data.siteId, MAX_ID),
            formName: text(data.formName, MAX_FORM_NAME),
            occurredAt: eventTime(data.submittedAt ?? event.time),
            sender: async () => {
              const found = await readSubmission(organizationId, submissionId);
              return found.status === "found" ? found.submission.contact : null;
            },
          },
          db,
          limitsFor ? { limitsFor } : {},
        );
        // biome-ignore lint/suspicious/noConsole: webhook observability
        console.log(
          `[Keystone events] form sender in ${organizationId}: ${outcome}`,
        );
      } catch (err) {
        console.error(
          "[Keystone events] failed to add form sender:",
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

const keystoneEventsWebhook = createKeystoneEventsWebhook();

export default keystoneEventsWebhook;
