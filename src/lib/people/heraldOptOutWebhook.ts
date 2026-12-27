import { sql } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { HERALD_EVENTS_WEBHOOK_SECRET } from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import describeError from "lib/logging/describeError";
import {
  addProductPerson,
  withdrawConsentByEmail,
} from "lib/people/productPeople";
import {
  eventTime,
  nonEmptyString,
  readVortexEvent,
} from "lib/vortex/signedEvent";

import type { resolveLimits } from "lib/entitlements";
import type { PersonSource } from "lib/people/productPeople";

/**
 * Withdraw the email consent of the person a Mantle-backed Herald audience
 * mailed, recording the unsubscribe's time as the last consent change (so an
 * older sign-up never grants it again). Matches on the workspace and the
 * person id together, so an event can only touch the workspace it names.
 * Returns whether consent changed (false when already withdrawn or the person
 * is gone)
 */
const withdrawEmailConsent = async (
  db: typeof dbPool,
  organizationId: string,
  personId: string,
  at: string,
): Promise<boolean> => {
  const result = await db.execute(
    sql`WITH target AS (
          SELECT id, email_consent AS had_consent
            FROM person
           WHERE organization_id = ${organizationId}
             AND id::text = ${personId}
           FOR UPDATE
        )
        UPDATE person
           SET email_consent = false,
               email_consent_changed_at = greatest(coalesce(person.email_consent_changed_at, ${at}::timestamptz), ${at}::timestamptz),
               updated_at = case when target.had_consent then now() else person.updated_at end
          FROM target
         WHERE person.id = target.id
     RETURNING target.had_consent`,
  );
  return result.rows.some((row) => row.had_consent === true);
};

/**
 * The Herald sign-up integrations Mantle mirrors subscribers from, each the
 * person source it records and how logs name it. A whitelist: a sign-up
 * through any other integration (or a contact added in Herald) is ignored
 */
const SIGNUP_SOURCES: Record<string, { source: PersonSource; label: string }> =
  {
    // newsletter sign-up forms on the workspace's Keystone sites
    keystone: { source: "keystone.newsletter", label: "Keystone newsletter" },
    // email signup blocks on the workspace's Blink pages
    blink: { source: "blink.signup", label: "Blink sign-up" },
  };

/** The mirrored sign-up integration an event's contact came through, if any */
const signupSourceOf = (integration: unknown) =>
  typeof integration === "string" && Object.hasOwn(SIGNUP_SOURCES, integration)
    ? SIGNUP_SOURCES[integration]
    : undefined;

interface HeraldOptOutWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs Herald events with, defaults to
   * HERALD_EVENTS_WEBHOOK_SECRET. When unset every request is refused (fail
   * closed)
   */
  webhookSecret?: string;
  /** The workspace's plan limits, defaults to the billing lookup */
  limitsFor?: typeof resolveLimits;
}

/**
 * `POST /webhooks/herald-events`: Herald's ecosystem events, delivered by
 * Vortex as HMAC-signed CloudEvents (envelope mode, `x-vortex-signature`, hex
 * HMAC-SHA256 of the raw body).
 *
 * - `herald.contact.unsubscribed` from a Mantle-backed audience
 *   (`audienceSource: "mantle"`): the person (`externalId`) in the workspace
 *   (`organizationId`) stops consenting to email, so every Mantle-backed
 *   audience leaves them out from then on
 * - `herald.contact.unsubscribed` from the workspace's Keystone newsletter
 *   (`signupIntegration: "keystone"`) or Blink sign-ups
 *   (`signupIntegration: "blink"`): the workspace's contacts with that
 *   address stop consenting to email, as Herald now suppresses it for the
 *   whole workspace
 * - `herald.contact.removed` from the workspace's Keystone newsletter or Blink
 *   sign-ups (the workspace took the subscriber off the list in Keystone,
 *   Blink or Herald, or deleted the list): the workspace's contacts with that
 *   address stop consenting to email, since Herald (the source of truth for
 *   subscriptions) no longer mails that contact. Timed by `removedAt`, and only for a contact
 *   whose consent last changed before it: unlike an unsubscribe, a removal is
 *   one contact off one list, so a removal delivered after the person signed
 *   up again and confirmed never takes that newer consent back. A subscriber
 *   removed while still `pending` never had consent, so nothing changes
 * - `herald.contact.created` for a Keystone newsletter or Blink sign-up
 *   subscriber who confirmed by email (`consentMethod: "double_opt_in"` with
 *   `confirmedAt`): added to the workspace's contacts with email consent
 *   (tagged `newsletter` or `blink`), when the workspace turned that source on
 *   and no later consent change was recorded (see addProductPerson). Herald
 *   owns subscriptions and consent; Mantle mirrors them
 *
 * Every opt-out and applied removal records its time as the contact's last
 * consent change, so a delayed or replayed sign-up never grants consent back. A
 * Keystone newsletter or Blink sign-up opt-out or removal also records that
 * subscriber's sign-up as handled, so a sign-up delivered after it never adds
 * a new contact with consent either. Opt-outs and removals apply whether or
 * not the workspace turned that source on: they only ever withdraw.
 *
 * Every other event, and opt-outs from Herald's own audiences, are acked
 * without effect. Nothing is announced back to Herald, so an opt-out cannot
 * loop. Herald keeps its own suppression for the address regardless.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body a
 * 400, and a failed write a 500 so Vortex retries it (every write is
 * idempotent). Never logs the event body, which carries an email address
 */
export const createHeraldOptOutWebhook = ({
  db = dbPool,
  webhookSecret = HERALD_EVENTS_WEBHOOK_SECRET,
  limitsFor,
}: HeraldOptOutWebhookDeps = {}) =>
  new Elysia({ name: "herald-opt-out-webhook" }).post(
    "/webhooks/herald-events",
    async ({ request, headers, set }) => {
      const read = readVortexEvent(
        await request.text(),
        headers["x-vortex-signature"],
        webhookSecret,
        "HERALD_EVENTS_WEBHOOK_SECRET",
      );
      if (!read.ok) {
        set.status = read.status;
        return { error: read.error };
      }

      const { event } = read;
      const data = event.data ?? {};
      const { organizationId } = data;
      if (!nonEmptyString(organizationId)) return { received: true };

      const signup = signupSourceOf(data.signupIntegration);

      try {
        if (
          event.type === "herald.contact.unsubscribed" &&
          data.audienceSource === "mantle" &&
          nonEmptyString(data.externalId)
        ) {
          const withdrawn = await withdrawEmailConsent(
            db,
            organizationId,
            data.externalId,
            eventTime(event.time),
          );
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Herald events] unsubscribe for person ${data.externalId}: ${withdrawn ? "consent withdrawn" : "no change"}`,
          );
        } else if (
          (event.type === "herald.contact.unsubscribed" ||
            event.type === "herald.contact.removed") &&
          signup &&
          nonEmptyString(data.address)
        ) {
          const removal = event.type === "herald.contact.removed";
          // a removal is timed by when Herald removed the contact, not when
          // Vortex delivered it
          const at =
            removal &&
            nonEmptyString(data.removedAt) &&
            !Number.isNaN(Date.parse(data.removedAt))
              ? data.removedAt
              : event.time;
          // a subscriber removed before confirming never had consent to take
          // back (and their sign-up is never announced)
          const withdrawn =
            removal && data.status === "pending"
              ? 0
              : await withdrawConsentByEmail(
                  organizationId,
                  data.address,
                  eventTime(at),
                  db,
                  {
                    // a sign-up for this contact delivered after this event is
                    // already handled, so it never adds them with consent
                    receiptKey: nonEmptyString(data.contactId)
                      ? `herald.contact:${data.contactId}`
                      : undefined,
                    // an unsubscribe suppresses the address for the whole
                    // workspace, so it always applies; a removal only when it
                    // is newer than the last consent change
                    onlyIfNewer: removal,
                  },
                );
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Herald events] ${signup.label} ${removal ? "removal" : "unsubscribe"} in ${organizationId}: ${withdrawn} contact(s) changed`,
          );
        } else if (
          event.type === "herald.contact.created" &&
          signup &&
          nonEmptyString(data.address) &&
          nonEmptyString(data.contactId)
        ) {
          const { address } = data;
          const outcome = await addProductPerson(
            {
              organizationId,
              source: signup.source,
              eventKey: `herald.contact:${data.contactId}`,
              sourceId: data.contactId,
              occurredAt: eventTime(data.confirmedAt ?? event.time),
              // consent only for a confirmed double opt-in (Herald owns it)
              confirmedAt:
                data.consentMethod === "double_opt_in" &&
                nonEmptyString(data.confirmedAt) &&
                !Number.isNaN(Date.parse(data.confirmedAt))
                  ? new Date(data.confirmedAt).toISOString()
                  : undefined,
              sender: async () => ({ email: address }),
            },
            db,
            limitsFor ? { limitsFor } : {},
          );
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Herald events] ${signup.label} subscriber in ${organizationId}: ${outcome}`,
          );
        }
      } catch (err) {
        console.error(
          "[Herald events] failed to apply event:",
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

const heraldOptOutWebhook = createHeraldOptOutWebhook();

export default heraldOptOutWebhook;
