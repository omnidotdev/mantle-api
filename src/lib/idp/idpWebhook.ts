import { createHmac, timingSafeEqual } from "node:crypto";

import { Elysia, t } from "elysia";

import {
  IDP_WEBHOOK_SECRET,
  OMNI_PARTNERS_ORGANIZATION_ID,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { deleteOrganizationData } from "lib/idp/deleteOrganizationData";
import describeError from "lib/logging/describeError";
import { forgetReferredUser } from "lib/partners/omniReferrals";
import { deleteWorkspacePrintFiles, printFiles } from "lib/printFiles";

import type { PrintFileStorage } from "lib/printFiles/storage";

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

interface IdpWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs identity events with, defaults to
   * IDP_WEBHOOK_SECRET. When unset every request is refused (fail closed)
   */
  webhookSecret?: string;
  /** Variant print files bucket, defaults to the configured one */
  getPrintFileStorage?: () => PrintFileStorage | undefined;
  /**
   * The workspace running Omni's partner program, defaults to
   * OMNI_PARTNERS_ORGANIZATION_ID. When unset a deleted user is acked
   * without effect
   */
  omniPartnersOrganizationId?: string;
}

/**
 * `POST /webhooks/idp`: Gatekeeper identity events, delivered by Vortex as
 * HMAC-signed webhooks (`x-idp-signature`, hex HMAC-SHA256 of the raw body).
 *
 * Handles `organization.deleted`: everything the deleted workspace keeps in
 * Mantle is deleted (see deleteOrganizationData), and then its variant print
 * files in object storage (TEMPORARY until Foundry, see lib/printFiles).
 *
 * Handles `user.deleted` (`{ eventType, userId, timestamp }`): a customer
 * referred through Omni's partner program is forgotten in the program's
 * workspace (OMNI_PARTNERS_ORGANIZATION_ID, see forgetReferredUser). A
 * referral that earned nothing is deleted, and one that did keeps its
 * commission records without the account's id or email hash. Invoices kept
 * for the user while their referral was on its way are deleted.
 *
 * Other events are acked without effect.
 *
 * No secret is a 503, a missing or bad signature a 401, an unreadable body or
 * a missing organization or user id a 400, and a failed deletion a 500 so
 * Vortex retries it (each deletion is idempotent). Never logs a deleted
 * user's id
 */
export const createIdpWebhook = ({
  db = dbPool,
  webhookSecret = IDP_WEBHOOK_SECRET,
  getPrintFileStorage = () => printFiles.storage,
  omniPartnersOrganizationId = OMNI_PARTNERS_ORGANIZATION_ID,
}: IdpWebhookDeps = {}) =>
  new Elysia({ name: "idp-webhook" }).post(
    "/webhooks/idp",
    async ({ request, headers, set }) => {
      const rawBody = await request.text();
      const signature = headers["x-idp-signature"];

      if (!webhookSecret) {
        console.warn(
          "IDP_WEBHOOK_SECRET not set, rejecting unverifiable IDP webhook",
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

      let event: {
        eventType?: unknown;
        organizationId?: unknown;
        userId?: unknown;
      };
      try {
        event = JSON.parse(rawBody);
      } catch {
        set.status = 400;
        return { error: "Invalid JSON" };
      }

      if (event.eventType === "user.deleted") {
        const { userId } = event;
        if (typeof userId !== "string" || !userId.trim()) {
          set.status = 400;
          return { error: "Missing userId" };
        }
        if (!omniPartnersOrganizationId) return { received: true };

        try {
          const { deleted, anonymized, unreferredInvoices } =
            await forgetReferredUser(
              db,
              omniPartnersOrganizationId,
              userId.trim(),
            );
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[IDP Webhook] user.deleted: ${deleted} referrals deleted, ${anonymized} anonymized, ${unreferredInvoices} kept invoices deleted`,
          );
        } catch (err) {
          console.error(
            "[IDP Webhook] user.deleted failed:",
            describeError(err),
          );
          set.status = 500;
          return { error: "Internal Server Error" };
        }

        return { received: true };
      }

      if (event.eventType !== "organization.deleted") {
        console.warn(
          `[IDP Webhook] Unhandled event type: ${String(event.eventType)}`,
        );
        return { received: true };
      }

      const { organizationId } = event;
      if (typeof organizationId !== "string" || !organizationId) {
        set.status = 400;
        return { error: "Missing organizationId" };
      }

      try {
        const counts = await deleteOrganizationData(organizationId, db);
        // After the rows, so a failure here retries with nothing left
        // pointing at the files
        counts.printFiles = await deleteWorkspacePrintFiles(
          organizationId,
          getPrintFileStorage(),
        );
        // biome-ignore lint/suspicious/noConsole: webhook observability
        console.log(
          `[IDP Webhook] organization.deleted for ${organizationId}: ${JSON.stringify(counts)}`,
        );
      } catch (err) {
        console.error(
          `[IDP Webhook] organization.deleted for ${organizationId} failed`,
          describeError(err),
        );
        set.status = 500;
        return { error: "Internal Server Error" };
      }

      return { received: true };
    },
    {
      headers: t.Object({
        "x-idp-signature": t.Optional(t.String()),
        "x-idp-event": t.Optional(t.String()),
      }),
    },
  );

const idpWebhook = createIdpWebhook();

export default idpWebhook;
