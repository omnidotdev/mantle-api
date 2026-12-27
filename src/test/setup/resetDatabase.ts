import { sql } from "drizzle-orm";

import type { TestDatabase } from "./createTestDatabase";

export const resetDatabase = async (db: TestDatabase["db"]): Promise<void> => {
	await db.execute(
		sql`TRUNCATE TABLE "document_numbering_config", "quote_line_item", "quote", "invoice_line_item", "invoice", "inventory_adjustment", "person", "company_member", "product", "company", "payment", "supplier", "credit_transaction", "organization_settings", "channel_connection", "person_external_link", "person_activity", "event_receipt", "product_external_link", "product_variant", "listing_template", "usage_event", "entitlement_snapshot", "custom_field", "saved_view", "email_campaign", "email_recipient", "api_key", "channel_order", "channel_order_line", "partner_program", "commission_rule", "partner", "referral_code", "conversion", "commission", "payout", "partner_non_cash_item", "pending_adjustment", "unreferred_invoice" CASCADE`,
	);
};
