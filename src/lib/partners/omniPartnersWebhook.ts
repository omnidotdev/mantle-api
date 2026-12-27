import { Elysia, t } from "elysia";

import {
  OMNI_PARTNERS_ORGANIZATION_ID,
  OMNI_PARTNERS_WEBHOOK_SECRET,
} from "lib/config/env.config";
import { dbPool } from "lib/db/db";
import { bypassOrganizationIds } from "lib/entitlements";
import describeError from "lib/logging/describeError";
import { eventTime, readVortexEvent } from "lib/vortex/signedEvent";
import { recordChannelDispute } from "./disputes";
import { emitCommissionEvents } from "./ledger";
import {
  recordInvoicePaid,
  recordInvoiceRefunded,
  recordReferral,
} from "./omniReferrals";

/** Longest id kept from an event */
const MAX_ID = 128;
const CODE = /^[a-z0-9-]{2,40}$/;
/** Most recent codes a referral carries (the referral cookie keeps three) */
const MAX_CODES = 3;
const SHA256 = /^[0-9a-f]{64}$/;
const CURRENCY = /^[A-Za-z]{3}$/;
/** A dispute status as the processor names it, e.g. needs_response */
const DISPUTE_STATUS = /^[a-z_]{1,40}$/;

const id = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() && value.length <= MAX_ID
    ? value.trim()
    : undefined;

/** A whole, non-negative amount in minor units */
const minorAmount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

/** A referral code as the link carried it, lowercased, or undefined */
const codeOf = (value: unknown): string | undefined => {
  const code = typeof value === "string" ? value.toLowerCase() : "";
  return CODE.test(code) ? code : undefined;
};

/**
 * A referral's codes, newest first: the valid, distinct entries of `codes`
 * (at most MAX_CODES), or `code` alone when an older identity provider sent
 * no list or none of it is valid
 */
const referralCodesOf = (data: Record<string, unknown>): string[] => {
  const codes: string[] = [];
  for (const raw of Array.isArray(data.codes) ? data.codes : []) {
    const code = codeOf(raw);
    if (code && !codes.includes(code)) codes.push(code);
    if (codes.length === MAX_CODES) break;
  }
  if (codes.length) return codes;

  const code = codeOf(data.code);
  return code ? [code] : [];
};

const sha256Of = (value: unknown): string | null =>
  typeof value === "string" && SHA256.test(value) ? value : null;

const currencyOf = (value: unknown): string | undefined =>
  typeof value === "string" && CURRENCY.test(value)
    ? value.toUpperCase()
    : undefined;

interface OmniPartnersWebhookDeps {
  /** Database client, defaults to the production pool */
  db?: typeof dbPool;
  /**
   * Shared secret Vortex signs these events with, defaults to
   * OMNI_PARTNERS_WEBHOOK_SECRET. When unset every request is refused (fail
   * closed)
   */
  webhookSecret?: string;
  /**
   * The workspace running Omni's partner program, defaults to
   * OMNI_PARTNERS_ORGANIZATION_ID. When unset every request is refused
   */
  organizationId?: string;
  /**
   * Workspaces whose invoices never earn: Omni's own and first-party
   * workspaces, defaults to BILLING_BYPASS_ORG_IDS. The program's own
   * workspace never earns either way
   */
  excludedWorkspaceIds?: () => ReadonlySet<string>;
}

/**
 * `POST /webhooks/omni-partners`: the events Omni's own partner program runs
 * on, delivered by Vortex as HMAC-signed CloudEvents (envelope mode,
 * `x-vortex-signature`, hex HMAC-SHA256 of the raw body). Everything lands in
 * the one workspace named by OMNI_PARTNERS_ORGANIZATION_ID
 * (lib/partners/omniReferrals).
 *
 * `gatekeeper.user.referred` records a sign-up through a partner's link: of
 * the user's recent codes (`codes`, newest first, or `code` alone from an
 * older identity provider), the newest one a partner holds (uncredited when
 * that code is switched off). The email
 * arrives hashed, plain and canonical, for self-referral only.
 * `aether.invoice.paid`
 * credits a referred customer's invoice inside the program's recurring
 * window, and `aether.invoice.refunded` undoes it. An invoice paid before
 * its owner's referral arrived is kept for a few days and credited when it
 * does (lib/partners/unreferredStore). `aether.invoice.disputed` holds a
 * disputed invoice's credit while the chargeback is open, undoes it
 * when lost and restores it when won (lib/partners/disputes). An invoice of
 * Omni's own or a first-party workspace earns nothing. A referred customer
 * who deletes their account is forgotten through the IdP webhook
 * (lib/idp/idpWebhook). Every other event, and one missing what it needs, is
 * acked without effect.
 *
 * No secret or workspace is a 503, a missing or bad signature a 401, an
 * unreadable body a 400, and a failed write a 500 so Vortex retries it (every
 * write is idempotent). Never logs the user's details
 */
export const createOmniPartnersWebhook = ({
  db = dbPool,
  webhookSecret = OMNI_PARTNERS_WEBHOOK_SECRET,
  organizationId = OMNI_PARTNERS_ORGANIZATION_ID,
  excludedWorkspaceIds = bypassOrganizationIds,
}: OmniPartnersWebhookDeps = {}) =>
  new Elysia({ name: "omni-partners-webhook" }).post(
    "/webhooks/omni-partners",
    async ({ request, headers, set }) => {
      const read = readVortexEvent(
        await request.text(),
        headers["x-vortex-signature"],
        webhookSecret,
        "OMNI_PARTNERS_WEBHOOK_SECRET",
      );
      if (!read.ok) {
        set.status = read.status;
        return { error: read.error };
      }
      if (!organizationId) {
        console.warn(
          "OMNI_PARTNERS_ORGANIZATION_ID not set, rejecting a partner program event",
        );
        set.status = 503;
        return { error: "Partner program not configured" };
      }

      const { event } = read;
      const data = event.data ?? {};

      try {
        if (event.type === "gatekeeper.user.referred") {
          const userId = id(data.userId);
          const codes = referralCodesOf(data);
          if (!userId || !codes.length) return { received: true };

          const { outcome, replayed, events } = await recordReferral(
            db,
            organizationId,
            {
              userId,
              codes,
              emailSha256: sha256Of(data.emailSha256),
              emailCanonicalSha256: sha256Of(data.emailCanonicalSha256),
              referredAt: eventTime(data.referredAt ?? event.time),
            },
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Omni partners] referral: ${outcome}${replayed ? ` (${replayed} invoices paid before it)` : ""}`,
          );
        } else if (event.type === "aether.invoice.paid") {
          const invoiceId = id(data.invoiceId);
          const ownerUserId = id(data.ownerUserId);
          const commissionableAmount = minorAmount(data.commissionableAmount);
          const currency = currencyOf(data.currency);
          if (!invoiceId || commissionableAmount === undefined || !currency)
            return { received: true };

          // Omni's own and first-party workspaces never earn a partner
          // anything, whoever owns them
          const workspaceId =
            data.entityType === "organization" ? id(data.entityId) : undefined;
          if (
            workspaceId &&
            (workspaceId === organizationId ||
              excludedWorkspaceIds().has(workspaceId))
          ) {
            // biome-ignore lint/suspicious/noConsole: webhook observability
            console.log(
              `[Omni partners] invoice ${invoiceId} paid: excluded_workspace`,
            );
            return { received: true };
          }

          // Without its owner the invoice cannot be matched to a referral, so
          // say so rather than drop it unseen (the invoice id only, no user details)
          if (!ownerUserId) {
            if (commissionableAmount > 0)
              console.warn(
                `[Omni partners] invoice ${invoiceId} paid without an owner user id, not credited`,
              );
            return { received: true };
          }

          const { outcome, events } = await recordInvoicePaid(
            db,
            organizationId,
            {
              invoiceId,
              ownerUserId,
              commissionableAmount,
              currency,
              paidAt: eventTime(data.paidAt ?? event.time),
            },
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(`[Omni partners] invoice ${invoiceId} paid: ${outcome}`);
        } else if (event.type === "aether.invoice.refunded") {
          const invoiceId = id(data.invoiceId);
          const amountRefunded = minorAmount(data.amountRefunded);
          const amountCharged = minorAmount(data.amountCharged);
          const currency = currencyOf(data.currency);
          if (
            !invoiceId ||
            amountRefunded === undefined ||
            amountCharged === undefined ||
            !currency ||
            typeof data.fullyRefunded !== "boolean"
          )
            return { received: true };

          const { outcome, events } = await recordInvoiceRefunded(
            db,
            organizationId,
            {
              invoiceId,
              amountRefunded,
              amountCharged,
              currency,
              fullyRefunded: data.fullyRefunded,
            },
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Omni partners] invoice ${invoiceId} refunded: ${outcome}`,
          );
        } else if (event.type === "aether.invoice.disputed") {
          const invoiceId = id(data.invoiceId);
          const disputeId = id(data.disputeId);
          const amountDisputed = minorAmount(data.amountDisputed);
          const currency = currencyOf(data.currency);
          const status =
            typeof data.status === "string" && DISPUTE_STATUS.test(data.status)
              ? data.status
              : undefined;
          if (
            !invoiceId ||
            !disputeId ||
            !status ||
            amountDisputed === undefined ||
            !currency
          )
            return { received: true };

          const { outcome, events } = await recordChannelDispute(
            db,
            organizationId,
            {
              channel: "omni",
              externalOrderId: invoiceId,
              disputeId,
              status,
              amountDisputed,
              currency,
              reportedAt: eventTime(event.time),
            },
          );
          emitCommissionEvents(events);
          // biome-ignore lint/suspicious/noConsole: webhook observability
          console.log(
            `[Omni partners] invoice ${invoiceId} disputed (${status}): ${outcome}`,
          );
        }
      } catch (err) {
        console.error(
          `[Omni partners] failed to record ${String(event.type)}:`,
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

const omniPartnersWebhook = createOmniPartnersWebhook();

export default omniPartnersWebhook;
