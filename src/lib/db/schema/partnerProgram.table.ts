import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const PARTNER_PROGRAM_STATUSES = ["active", "paused"] as const;

/**
 * A partner program: the terms every partner in it earns under (Partners
 * module). Its default commission rule lives in commission_rule
 */
export const partnerProgramTable = pgTable(
  "partner_program",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    name: text().notNull(),
    status: text()
      .$type<(typeof PARTNER_PROGRAM_STATUSES)[number]>()
      .notNull()
      .default("active"),
    currency: text().notNull().default("USD"),
    /** Days after a sale before its commission is approved */
    holdDays: integer("hold_days").notNull().default(30),
    /** Smallest balance paid out without an explicit amount */
    minimumPayout: numeric("minimum_payout", { precision: 12, scale: 2 })
      .notNull()
      .default("25.00"),
    /** Etsy shop name, for the partner's coupon link */
    etsyShop: text("etsy_shop"),
    /**
     * The Halo store whose orders credit partners' codes (halo.order.*
     * events), in this program's workspace; at most one program per store
     */
    haloStoreId: uuid("halo_store_id"),
    /**
     * The Halo store's storefront, e.g. https://aerialbiotechnics.com;
     * partners' links open it with `?code=<code>` so the code is applied
     */
    haloStoreUrl: text("halo_store_url"),
    /** Percent off the buyer gets with a partner's code */
    buyerDiscountPercent: integer("buyer_discount_percent")
      .notNull()
      .default(10),
    /**
     * Months a referred customer's payments keep earning, counted from the
     * day of their first paid invoice; null when only that first invoice
     * earns (subscription referrals, lib/partners/omniReferrals)
     */
    recurringMonths: integer("recurring_months"),
    /**
     * The site partners link to with `?ref=<code>`, e.g. https://omni.dev;
     * set, each partner's page builds their links to it
     */
    linkSite: text("link_site"),
    /** Partner agreement (markdown) */
    terms: text(),
    /**
     * The agreement's version, stated wherever its `[VERSION]` blank is, and
     * the day it was set. Raised on every change once a partner was sent the
     * current version, so each partner's copy stays tied to one version
     */
    termsVersion: integer("terms_version").notNull().default(1),
    termsVersionDate: date("terms_version_date", { mode: "string" })
      .notNull()
      .default(sql`current_date`),
    /**
     * Where partner emails (the welcome, payment statements) come from, e.g.
     * partners@example.com, on a domain verified in the workspace's Herald.
     * The workspace's email (Settings) when unset
     */
    partnerSenderEmail: text("partner_sender_email"),
    /**
     * The welcome email a partner gets when dispatched, with blanks such as
     * [NAME], [CODE] and [LINK] (lib/partners/emails). Mantle's own when unset
     */
    welcomeSubject: text("welcome_subject"),
    welcomeMessage: text("welcome_message"),
    /**
     * The brand site partners can link to when their code lives on Etsy, e.g.
     * https://matterforge.io; its pages take `?partner=<code>` and pass the
     * code on to the shop
     */
    guideSite: text("guide_site"),
    /**
     * The partner guide and dashboard (lib/partners/guide): the brand color
     * as #rrggbb, a small PNG logo as a data URI, and the owner's own lines,
     * one per line. A page is `Label | /path`; notes and posting rules are
     * plain sentences, and Mantle's own posting rules are used when unset
     */
    guideAccent: text("guide_accent"),
    guideLogo: text("guide_logo"),
    guidePages: text("guide_pages"),
    guideNotes: text("guide_notes"),
    guidePosting: text("guide_posting"),
    /** When Etsy orders were last imported (kept by the import) */
    lastImportAt: timestamp("last_import_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * Latest sale date in any imported Etsy export, coded or not: synced
     * coupon orders after it are not imported yet (kept by the import)
     */
    lastImportedOrderOn: date("last_imported_order_on", { mode: "string" }),
    /**
     * Day the monthly owner digest last went out (or was skipped with nothing
     * to say) for the program's workspace, so each month sends once
     */
    lastDigestOn: date("last_digest_on", { mode: "string" }),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_program_organization_id_idx").on(table.organizationId),
    uniqueIndex("partner_program_organization_halo_store_idx").on(
      table.organizationId,
      table.haloStoreId,
    ),
    check(
      "partner_program_status_check",
      sql`${table.status} in ('active','paused')`,
    ),
    check(
      "partner_program_currency_check",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check("partner_program_hold_days_check", sql`${table.holdDays} >= 0`),
    check(
      "partner_program_recurring_months_check",
      sql`${table.recurringMonths} is null or ${table.recurringMonths} between 1 and 120`,
    ),
    check(
      "partner_program_link_site_check",
      sql`${table.linkSite} is null or ${table.linkSite} ~ '^https://[a-z0-9.-]+[a-z0-9]$'`,
    ),
    check(
      "partner_program_halo_store_url_check",
      sql`${table.haloStoreUrl} is null or ${table.haloStoreUrl} ~ '^https://[a-z0-9.-]+[a-z0-9]$'`,
    ),
    check(
      "partner_program_guide_site_check",
      sql`${table.guideSite} is null or ${table.guideSite} ~ '^https://[a-z0-9.-]+[a-z0-9]$'`,
    ),
    check(
      "partner_program_guide_accent_check",
      sql`${table.guideAccent} is null or ${table.guideAccent} ~ '^#[0-9a-f]{6}$'`,
    ),
    check(
      "partner_program_guide_logo_check",
      sql`${table.guideLogo} is null or (${table.guideLogo} like 'data:image/png_base64,%' and length(${table.guideLogo}) <= 150000)`,
    ),
    check(
      "partner_program_guide_text_check",
      sql`length(coalesce(${table.guidePages}, '')) <= 2000 and length(coalesce(${table.guideNotes}, '')) <= 2000 and length(coalesce(${table.guidePosting}, '')) <= 4000`,
    ),
    check(
      "partner_program_terms_version_check",
      sql`${table.termsVersion} >= 1`,
    ),
    check(
      "partner_program_partner_sender_email_check",
      sql`${table.partnerSenderEmail} is null or (${table.partnerSenderEmail} like '_%@_%._%' and ${table.partnerSenderEmail} not like '% %')`,
    ),
    check(
      "partner_program_welcome_check",
      sql`length(coalesce(${table.welcomeSubject}, '')) <= 200 and length(coalesce(${table.welcomeMessage}, '')) <= 20000`,
    ),
    check(
      "partner_program_minimum_payout_check",
      sql`${table.minimumPayout} >= 0`,
    ),
    check(
      "partner_program_buyer_discount_check",
      sql`${table.buyerDiscountPercent} between 0 and 100`,
    ),
  ],
);

export type InsertPartnerProgram = InferInsertModel<typeof partnerProgramTable>;
export type SelectPartnerProgram = InferSelectModel<typeof partnerProgramTable>;
