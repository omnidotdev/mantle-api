import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * A paid Omni invoice whose owner had no referral yet (Partners module, Omni
 * channel only). Gatekeeper's `gatekeeper.user.referred` can arrive after the
 * user's first `aether.invoice.paid`, so the invoice is kept here for a short
 * while and credited, then removed, when the referral is recorded, as if the
 * events had arrived in order (lib/partners/unreferredStore). One per invoice.
 * The owner is kept as a SHA-256 of their account id, never the id, with only
 * what crediting the invoice needs. One no referral claims within the
 * retention is ignored and pruned. Never exposed in GraphQL
 */
export const unreferredInvoiceTable = pgTable(
  "unreferred_invoice",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** The workspace running the partner program */
    organizationId: text("organization_id").notNull(),
    /** Hex SHA-256 of the paying workspace owner's account id */
    ownerSha256: text("owner_sha256").notNull(),
    invoiceId: text("invoice_id").notNull(),
    /** Subscription-only amount in the currency's minor units */
    commissionableAmount: bigint("commissionable_amount", {
      mode: "number",
    }).notNull(),
    /** Uppercase ISO 4217 */
    currency: text().notNull(),
    paidAt: timestamp("paid_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex("unreferred_invoice_organization_invoice_idx").on(
      table.organizationId,
      table.invoiceId,
    ),
    index("unreferred_invoice_organization_owner_idx").on(
      table.organizationId,
      table.ownerSha256,
    ),
    index("unreferred_invoice_created_at_idx").on(table.createdAt),
    check(
      "unreferred_invoice_commissionable_amount_check",
      sql`${table.commissionableAmount} > 0`,
    ),
  ],
);

export type InsertUnreferredInvoice = InferInsertModel<
  typeof unreferredInvoiceTable
>;
export type SelectUnreferredInvoice = InferSelectModel<
  typeof unreferredInvoiceTable
>;
