import { jsonPgSmartTags } from "postgraphile/utils";

/**
 * Keep internal data out of the GraphQL schema entirely (`-*`):
 * - `usage_event`: the plan usage ledger (invoices created per period). It is
 *   written and counted by the plan limit plugin only; the app reads usage
 *   through `workspacePlan`
 * - `entitlement_snapshot`: each workspace's last known plan, the billing
 *   outage fallback read by lib/entitlements only
 * - `channel_connection.credentials`: a sales channel's stored OAuth tokens.
 *   Only the sync scripts read them, straight from the database; no GraphQL
 *   caller, not even a workspace owner, gets them back
 *
 * The credit ledger is append-only (`-insert -update -delete` on the generated
 * CRUD): entries are written only by issueCredit, applyInvoiceCredit and the
 * overpayment flow, which validate the kind and amount. A generated create
 * would let a member write a system kind (`overpayment`, `application`,
 * `void`), and an update or delete would rewrite history the balance and
 * MyFi's books are derived from
 *
 * A record's workspace is set once (`organization_id`, `-update`): moving a
 * record would carry it past the target workspace's plan limits and leave its
 * links pointing at the old workspace
 *
 * An inventory adjustment's product and quantity are set once (`-update`):
 * the adjustment already moved that product's stock, so editing either would
 * leave the log and the on-hand quantity disagreeing. Delete and re-record
 * instead
 *
 * A custom field's entity and type are set once (`-update`): records already
 * hold values shaped for that type on that record kind. Delete and re-create
 * the field instead
 *
 * API keys are read-only (`-insert -update -delete`): createApiKey and
 * revokeApiKey are the only writes, owner or admin only, and `key_hash` is
 * hidden so no caller ever reads it back
 *
 * A workspace's switched-on modules (`organization_settings.enabled_modules`)
 * are written only by setWorkspaceModule, which checks the caller's role, the
 * plan and each module's dependencies (`-attribute:insert -attribute:update`)
 *
 * Partners: a partner's program, a referral code's partner and value, a
 * non-cash item's partner, and a commission rule's program and partner are
 * set once (`-update`); a code
 * already shared with buyers is switched off and a new one added instead. A
 * partner's level sales (`partner.level_sales`, the high-water mark of
 * approved sales its level is figured from) are kept by the partner ledger
 * only (`-attribute:insert -attribute:update`), as are a partner's
 * onboarding request, the agreement sent with it, and received tax form
 * (written by sendPartnerOnboarding, Signet's events and the onboarding
 * reconcile only; an unconfirmed send's idempotency key is hidden), a
 * program's last
 * import time, latest imported sale date and last digest day, and a code's
 * late uses
 * (`referral_code.late_uses`, kept by the import). Conversions, commissions
 * and payouts (the money ledger) are read-only (`-insert -update -delete`): the partner
 * ledger (lib/partners/store) is their only writer, through the Partners
 * mutations, and the statement lines kept on a payout are hidden (`-*`).
 * Referrals (customers who signed up through a partner's link) are
 * read-only too, written by the referral webhook only, and the hash of the
 * customer's email kept to block self-referral is hidden (`-*`). Refunds and
 * chargebacks kept for a sale not recorded yet (`pending_adjustment`) are
 * hidden (`-*`): the partner ledger applies them when the sale arrives. So
 * are Omni invoices kept for a referral not recorded yet
 * (`unreferred_invoice`), credited when the referral arrives
 *
 * Person activities (where a contact came from, e.g. a Keystone site form)
 * are read-only (`-insert -update -delete`): Mantle's event webhooks are their
 * only writer, and they go with their contact. The receipts those webhooks
 * recognize a redelivered event by (`event_receipt`) are hidden (`-*`). When a
 * person's email consent last changed (`email_consent_changed_at`) and the
 * counts of people from Keystone and Blink a plan limit kept out
 * (`people_from_keystone_skipped*`, `people_from_blink_skipped*`) are
 * read-only: the server stamps them
 *
 * Channel orders and their lines are read-only (`-insert -update -delete`):
 * the order sync (lib/channels/orders) and markOrderShipped are the only
 * writes. An order's link to its channel connection is hidden (`-*`), so a
 * member never reaches the admin-only connection through an order (or
 * filters orders by it). An order's shipping address can be neither filtered
 * nor sorted on, so no member can probe it; ShippingAddressGuardPlugin serves
 * its value to trusted services and workspace owners and admins only
 */
const HIDDEN = { behavior: "-*" } as const;
/**
 * Partner applications come in through submitPartnerApplication and are
 * reviewed through approvePartnerApplication and declinePartnerApplication
 * only (`-insert -update`); an owner may still delete spam
 */
const APPLICATION_HISTORY = { behavior: "-insert -update" } as const;
const CREATE_ONLY = { behavior: "-attribute:update" } as const;
/**
 * A partner's product picks are added and removed, never edited (`-update`):
 * changing a rule is removing one and adding another
 */
const PICK_RULES = { behavior: "-update" } as const;
const APPEND_ONLY = { behavior: "-insert -update -delete" } as const;
const READ_ONLY = { behavior: "-insert -update -delete" } as const;
const SERVER_ONLY = {
  behavior: "-attribute:insert -attribute:update",
} as const;
const UNSEARCHABLE = {
  behavior: "-attribute:filterBy -attribute:orderBy",
} as const;

/**
 * Email campaigns are history: Herald now writes and sends email, so a
 * campaign is never created or edited here (`-insert -update`; an unsent one
 * may still be deleted). Its recipients are neither added nor removed
 * (`-insert -delete`), and only Herald's webhooks and the reply check write
 * these columns; a member may only mark that someone replied
 */
const CAMPAIGN_HISTORY = { behavior: "-insert -update" } as const;
const RECIPIENT_HISTORY = { behavior: "-insert -delete" } as const;
const RECIPIENT_SERVER_COLUMNS = [
  "campaign_id",
  "person_id",
  "email",
  "variables",
  "status",
  "herald_message_id",
  "error",
  "sent_at",
  "delivered_at",
  "opened_at",
  "open_count",
  "clicked_at",
];

/** Tables with their own workspace column */
const WORKSPACE_TABLES = [
  "channel_connection",
  "channel_order",
  "commission",
  "commission_rule",
  "company",
  "conversion",
  "credit_transaction",
  "custom_field",
  "document_numbering_config",
  "email_campaign",
  "invoice",
  "listing_template",
  "organization_settings",
  "partner",
  "partner_application",
  "partner_code_request",
  "partner_non_cash_item",
  "partner_product_pick",
  "partner_program",
  "payout",
  "person",
  "person_activity",
  "product",
  "product_variant",
  "quote",
  "referral",
  "referral_code",
  "saved_view",
  "supplier",
];

const HideInternalDataPlugin = jsonPgSmartTags(
  {
    version: 1,
    config: {
      class: {
        usage_event: { tags: HIDDEN },
        event_receipt: { tags: HIDDEN },
        // Refunds and chargebacks kept for a sale not recorded yet
        // (lib/partners/pendingStore)
        pending_adjustment: { tags: HIDDEN },
        // Omni invoices kept for a referral not recorded yet
        // (lib/partners/unreferredStore)
        unreferred_invoice: { tags: HIDDEN },
        entitlement_snapshot: { tags: HIDDEN },
        credit_transaction: { tags: APPEND_ONLY },
        api_key: { tags: READ_ONLY },
        channel_order: { tags: READ_ONLY },
        channel_order_line: { tags: READ_ONLY },
        conversion: { tags: READ_ONLY },
        commission: { tags: READ_ONLY },
        // Changed only through setCommissionRule, which keeps each rule's history
        commission_rule: { tags: READ_ONLY },
        payout: { tags: READ_ONLY },
        // Written only by the referral webhook (lib/partners/omniReferrals)
        referral: { tags: READ_ONLY },
        partner_application: { tags: APPLICATION_HISTORY },
        // Asked for on the partner dashboard, reviewed through
        // reviewPartnerCodeRequest only
        partner_code_request: { tags: READ_ONLY },
        // Dashboard sign-in codes and sessions (lib/partners/portal)
        partner_portal_session: { tags: HIDDEN },
        partner_product_pick: { tags: PICK_RULES },
        person_activity: { tags: READ_ONLY },
        email_campaign: { tags: CAMPAIGN_HISTORY },
        email_recipient: { tags: RECIPIENT_HISTORY },
      },
      attribute: {
        ...Object.fromEntries(
          WORKSPACE_TABLES.map((table) => [
            `${table}.organization_id`,
            { tags: CREATE_ONLY },
          ]),
        ),
        "channel_connection.credentials": { tags: HIDDEN },
        "api_key.key_hash": { tags: HIDDEN },
        "channel_order.shipping_address": { tags: UNSEARCHABLE },
        "channel_order.ship_claimed_at": { tags: HIDDEN },
        "organization_settings.enabled_modules": { tags: SERVER_ONLY },
        "person.email_consent_changed_at": { tags: SERVER_ONLY },
        "organization_settings.people_from_keystone_skipped": {
          tags: SERVER_ONLY,
        },
        "organization_settings.people_from_keystone_skipped_at": {
          tags: SERVER_ONLY,
        },
        "organization_settings.people_from_blink_skipped": {
          tags: SERVER_ONLY,
        },
        "organization_settings.people_from_blink_skipped_at": {
          tags: SERVER_ONLY,
        },
        "custom_field.entity": { tags: CREATE_ONLY },
        "custom_field.type": { tags: CREATE_ONLY },
        "inventory_adjustment.product_id": { tags: CREATE_ONLY },
        "inventory_adjustment.quantity_change": { tags: CREATE_ONLY },
        "partner.program_id": { tags: CREATE_ONLY },
        "partner_non_cash_item.partner_id": { tags: CREATE_ONLY },
        "partner.level_sales": { tags: SERVER_ONLY },
        "partner.onboarding_document_id": { tags: SERVER_ONLY },
        "partner.welcome_sent_on": { tags: SERVER_ONLY },
        "partner.dispatch_held_on": { tags: SERVER_ONLY },
        "partner.pause_reminder_sent_at": { tags: SERVER_ONLY },
        "partner.onboarding_sent_on": { tags: SERVER_ONLY },
        "partner.onboarding_partner_signed_on": { tags: SERVER_ONLY },
        "partner.tax_form_received_on": { tags: SERVER_ONLY },
        "partner.tax_form_url": { tags: SERVER_ONLY },
        "partner.agreement_text": { tags: SERVER_ONLY },
        "partner.agreement_sha256": { tags: SERVER_ONLY },
        "partner.agreement_version": { tags: SERVER_ONLY },
        "partner.agreement_terms_version": { tags: SERVER_ONLY },
        "partner.agreement_sent_at": { tags: SERVER_ONLY },
        "partner.onboarding_request_key": { tags: HIDDEN },
        "partner.guide_due_on": { tags: HIDDEN },
        "partner_application.review_notified_at": { tags: HIDDEN },
        "partner_program.last_import_at": { tags: SERVER_ONLY },
        "partner_program.last_imported_order_on": { tags: SERVER_ONLY },
        "partner_program.last_digest_on": { tags: SERVER_ONLY },
        "referral_code.partner_id": { tags: CREATE_ONLY },
        "referral_code.code": { tags: CREATE_ONLY },
        "referral_code.late_uses": { tags: SERVER_ONLY },
        "referral.email_sha256": { tags: HIDDEN },
        // Read only by the partner's statement email (lib/partners/notify)
        "payout.statement_lines": { tags: HIDDEN },
        "commission_rule.program_id": { tags: CREATE_ONLY },
        "commission_rule.partner_id": { tags: CREATE_ONLY },
        ...Object.fromEntries(
          RECIPIENT_SERVER_COLUMNS.map((column) => [
            `email_recipient.${column}`,
            { tags: SERVER_ONLY },
          ]),
        ),
      },
      constraint: {
        "channel_order.channel_order_connection_id_channel_connection_id_fk": {
          tags: HIDDEN,
        },
      },
    },
  },
  null,
  { name: "HideInternalDataPlugin" },
);

export default HideInternalDataPlugin;
