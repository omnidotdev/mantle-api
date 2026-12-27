import { eq } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  apiKeyTable,
  channelConnectionTable,
  channelOrderTable,
  commissionRuleTable,
  commissionTable,
  companyTable,
  conversionTable,
  creditTransactionTable,
  customFieldTable,
  documentNumberingConfigTable,
  emailCampaignTable,
  entitlementSnapshotTable,
  eventReceiptTable,
  invoiceTable,
  listingTemplateTable,
  organizationSettingsTable,
  partnerApplicationTable,
  partnerCodeRequestTable,
  partnerNonCashItemTable,
  partnerPortalCodeTable,
  partnerPortalSessionTable,
  partnerProductPickTable,
  partnerProgramTable,
  partnerTable,
  payoutTable,
  pendingAdjustmentTable,
  personActivityTable,
  personTable,
  productTable,
  productVariantTable,
  quoteTable,
  referralCodeTable,
  referralTable,
  savedViewTable,
  supplierTable,
  unreferredInvoiceTable,
  usageEventTable,
} from "lib/db/schema";

/** Rows deleted per table */
type OrganizationDeletionCounts = Record<string, number>;

/**
 * Every table keyed by `organization_id` that has an `id`, in the order its
 * rows are deleted. A table without `organization_id` goes with its parent
 * by cascade. The schema guard (organizationDeletionCoverage test) fails when
 * a workspace table is missing here
 */
export const ORGANIZATION_DELETION_STEPS = [
  ["creditTransactions", creditTransactionTable],
  ["quotes", quoteTable],
  ["invoices", invoiceTable],
  ["documentNumberingConfigs", documentNumberingConfigTable],
  // Lines cascade with their order, and point at variants without a cascade
  ["channelOrders", channelOrderTable],
  ["partnerProductPicks", partnerProductPickTable],
  ["productVariants", productVariantTable],
  ["products", productTable],
  ["listingTemplates", listingTemplateTable],
  ["suppliers", supplierTable],
  ["referrals", referralTable],
  ["unreferredInvoices", unreferredInvoiceTable],
  ["commissions", commissionTable],
  ["conversions", conversionTable],
  ["payouts", payoutTable],
  ["pendingAdjustments", pendingAdjustmentTable],
  // Restricts its partner, so it goes before partners
  ["partnerNonCashItems", partnerNonCashItemTable],
  ["partnerApplications", partnerApplicationTable],
  ["partnerCodeRequests", partnerCodeRequestTable],
  ["partnerPortalCodes", partnerPortalCodeTable],
  ["partnerPortalSessions", partnerPortalSessionTable],
  ["referralCodes", referralCodeTable],
  ["commissionRules", commissionRuleTable],
  ["partners", partnerTable],
  ["partnerPrograms", partnerProgramTable],
  ["companies", companyTable],
  ["personActivities", personActivityTable],
  ["people", personTable],
  ["emailCampaigns", emailCampaignTable],
  ["customFields", customFieldTable],
  ["savedViews", savedViewTable],
  ["channelConnections", channelConnectionTable],
  ["apiKeys", apiKeyTable],
  ["organizationSettings", organizationSettingsTable],
  ["usageEvents", usageEventTable],
  ["entitlementSnapshots", entitlementSnapshotTable],
] as const;

/**
 * Delete everything Mantle keeps for a deleted workspace (Gatekeeper
 * organization): its credit ledger, quotes, invoices (with their line items
 * and payments), document numbering, sales channel orders (with their lines),
 * products (with their variants, external links and inventory adjustments),
 * listing templates, suppliers, companies and people (with their memberships,
 * external links and activities, and the receipts of the events that added
 * them), partner programs (with their partners, partner applications,
 * product picks, non-cash items, referral codes, referrals, commission rules,
 * conversions, commissions, payouts, and refunds, chargebacks and paid
 * invoices still waiting for their sale or referral), custom field definitions, email campaigns (with their
 * recipients), saved views, sales channel connections (and the credentials
 * they hold), API keys, its settings (including the workspace profile), its
 * plan usage ledger, and its last known plan.
 *
 * The records are the workspace's own, kept on its behalf, so they go with it.
 * One transaction, ordered so no row is left pointing at a deleted one: a
 * line item references its product without a cascade, so invoices and quotes
 * go before products, and quotes and invoices reference companies and people,
 * as partners do (without a cascade). A non-cash item restricts its partner,
 * so it goes before partners.
 * Idempotent: a workspace with nothing left is a no-op
 */
export const deleteOrganizationData = async (
  organizationId: string,
  db: typeof dbPool = dbPool,
): Promise<OrganizationDeletionCounts> =>
  db.transaction(async (tx) => {
    const counts: OrganizationDeletionCounts = {};

    for (const [name, table] of ORGANIZATION_DELETION_STEPS) {
      const rows = await tx
        .delete(table)
        .where(eq(table.organizationId, organizationId))
        .returning({ id: table.id });
      counts[name] = rows.length;
    }

    // keyed by workspace and event, with no id of their own
    const receipts = await tx
      .delete(eventReceiptTable)
      .where(eq(eventReceiptTable.organizationId, organizationId))
      .returning({ key: eventReceiptTable.eventKey });
    counts.eventReceipts = receipts.length;

    return counts;
  });
