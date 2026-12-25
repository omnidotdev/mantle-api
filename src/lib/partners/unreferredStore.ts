/**
 * Paid Omni invoices whose owner has no referral yet (see
 * unreferredInvoiceTable). Gatekeeper sends `gatekeeper.user.referred`
 * through an outbox that retries with backoff and a recovery job, while
 * Aether's `aether.invoice.paid` follows Stripe's own retries, so a
 * customer's first invoice can arrive before their referral. Each such
 * invoice is kept here for UNREFERRED_INVOICE_DAYS, and ./omniReferrals
 * credits it when the referral is recorded. The owner is kept as a hash of
 * their account id only. Every function runs inside the partner ledger lock
 * (./store withPartnersLock), so an invoice and its referral never interleave
 */

import { createHash } from "node:crypto";

import { and, eq, lt, sql } from "drizzle-orm";

import { unreferredInvoiceTable } from "lib/db/schema";

import type { ChannelDb } from "lib/channels/store";
import type { LedgerTx } from "./store";

/**
 * Days a kept invoice waits for its referral, counted from when Mantle
 * received it. Gatekeeper's relay looks back 7 days for a referral that
 * never got its event (`REFERRAL_RECHECK_WINDOW_MS` in gatekeeper-app
 * lib/webhooks/deletionOutbox), and Stripe retries a paid event for up to 3
 * days, so 10 days covers the latest a referral can still arrive for an
 * invoice paid after its sign-up. Kept no longer: these are mostly customers
 * nobody referred
 */
const UNREFERRED_INVOICE_DAYS = 10;

/** An invoice as kept, what crediting it needs */
export interface UnreferredInvoice {
  invoiceId: string;
  commissionableAmount: number;
  currency: string;
  /** ISO time */
  paidAt: string;
}

/** Hex SHA-256 of an account id, so the id itself is never kept */
export const userIdSha256 = (userId: string) =>
  createHash("sha256").update(userId).digest("hex");

const ofOwner = (organizationId: string, userId: string) =>
  and(
    eq(unreferredInvoiceTable.organizationId, organizationId),
    eq(unreferredInvoiceTable.ownerSha256, userIdSha256(userId)),
  );

const isCurrent = sql<boolean>`${unreferredInvoiceTable.createdAt} >= now() - make_interval(days => ${UNREFERRED_INVOICE_DAYS})`;

/** Keep a paid invoice of `userId` until their referral arrives. Kept again, nothing changes */
export const saveUnreferredInvoice = async (
  tx: LedgerTx,
  organizationId: string,
  userId: string,
  invoice: UnreferredInvoice,
): Promise<void> => {
  await tx
    .insert(unreferredInvoiceTable)
    .values({ organizationId, ownerSha256: userIdSha256(userId), ...invoice })
    .onConflictDoNothing({
      target: [
        unreferredInvoiceTable.organizationId,
        unreferredInvoiceTable.invoiceId,
      ],
    });
};

/**
 * Remove every invoice kept for `userId` and return the ones still current,
 * oldest paid first
 */
export const takeUnreferredInvoices = async (
  tx: LedgerTx,
  organizationId: string,
  userId: string,
): Promise<UnreferredInvoice[]> => {
  const rows = await tx
    .delete(unreferredInvoiceTable)
    .where(ofOwner(organizationId, userId))
    .returning({
      invoiceId: unreferredInvoiceTable.invoiceId,
      commissionableAmount: unreferredInvoiceTable.commissionableAmount,
      currency: unreferredInvoiceTable.currency,
      paidAt: sql<string>`to_json(${unreferredInvoiceTable.paidAt}) #>> '{}'`,
      current: isCurrent,
    });

  return rows
    .filter((row) => row.current)
    .sort((a, b) => Date.parse(a.paidAt) - Date.parse(b.paidAt))
    .map(({ current: _, ...invoice }) => invoice);
};

/** Remove every invoice kept for `userId`. Returns how many were removed */
export const discardUnreferredInvoices = async (
  tx: LedgerTx,
  organizationId: string,
  userId: string,
): Promise<number> => {
  const removed = await tx
    .delete(unreferredInvoiceTable)
    .where(ofOwner(organizationId, userId))
    .returning({ id: unreferredInvoiceTable.id });

  return removed.length;
};

/**
 * Remove every invoice no referral claimed within UNREFERRED_INVOICE_DAYS, in
 * every workspace. Returns how many were removed
 */
export const pruneUnreferredInvoices = async (
  db: ChannelDb,
): Promise<number> => {
  const removed = await db
    .delete(unreferredInvoiceTable)
    .where(
      lt(
        unreferredInvoiceTable.createdAt,
        sql`now() - make_interval(days => ${UNREFERRED_INVOICE_DAYS})`,
      ),
    )
    .returning({ id: unreferredInvoiceTable.id });

  return removed.length;
};
