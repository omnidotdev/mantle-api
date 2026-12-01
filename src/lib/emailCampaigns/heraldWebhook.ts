import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import { dbPool } from "lib/db/db";
import { applyHeraldEvent, heraldCredentials } from "lib/emailCampaigns";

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

/**
 * `POST /webhooks/herald/:organizationId`: delivery and engagement events for
 * a workspace's campaign emails, signed by Herald (`x-herald-signature`, hex
 * HMAC-SHA256 of the raw body) with the secret Herald issued when the
 * workspace connected.
 *
 * A workspace with no connection, or a bad signature, is a 401; events for
 * messages that are not campaign emails (other mail the same Herald account
 * sends) are acked without effect
 */
export const createHeraldWebhook = ({
  db = dbPool,
}: {
  db?: typeof dbPool;
} = {}) =>
  new Elysia({ name: "herald-webhook" }).post(
    "/webhooks/herald/:organizationId",
    async ({ request, headers, params, set }) => {
      const rawBody = await request.text();
      const signature = headers["x-herald-signature"];
      const credentials = await heraldCredentials(db, params.organizationId);

      if (
        !credentials ||
        !signature ||
        !verifySignature(rawBody, signature, credentials.webhookSecret)
      ) {
        set.status = 401;
        return { error: "Invalid signature" };
      }

      let event: { event?: unknown; messageId?: unknown; timestamp?: unknown };
      try {
        event = JSON.parse(rawBody);
      } catch {
        set.status = 400;
        return { error: "Invalid JSON" };
      }

      if (
        typeof event.event !== "string" ||
        typeof event.messageId !== "string"
      ) {
        return { received: true };
      }

      await applyHeraldEvent(db, params.organizationId, {
        event: event.event,
        messageId: event.messageId,
        timestamp: typeof event.timestamp === "string" ? event.timestamp : "",
      });

      return { received: true };
    },
    {
      params: t.Object({ organizationId: t.String() }),
      headers: t.Object({ "x-herald-signature": t.Optional(t.String()) }),
    },
  );

const heraldWebhook = createHeraldWebhook();

export default heraldWebhook;
