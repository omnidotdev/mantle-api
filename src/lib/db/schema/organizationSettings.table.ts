import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const organizationSettingsTable = pgTable(
  "organization_settings",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    accentColor: varchar("accent_color", { length: 7 }).default("#0d9488"),
    // Workspace profile shown on invoices, quotes and contracts
    companyName: text("company_name"),
    contactName: text("contact_name"),
    contactTitle: text("contact_title"),
    /** The owner's title beside their name when they countersign agreements, e.g. "Owner" */
    signerTitle: text("signer_title"),
    /**
     * Where the company was formed and what kind of entity it is, as partner
     * agreements state them, e.g. "Minnesota" and "limited liability company"
     */
    stateOfFormation: text("state_of_formation"),
    entityType: text("entity_type"),
    /** The company's privacy policy, which partner agreements point to */
    privacyUrl: text("privacy_url"),
    /**
     * The workspace's IANA time zone, e.g. America/Chicago. Every day it
     * records (a signed day, a paid day, a partner's start) is a day in this
     * zone; UTC when unset. Checked on write (lib/time/localDay)
     */
    timezone: text(),
    email: text(),
    phone: text(),
    website: text(),
    addressLine1: text("address_line1"),
    addressLine2: text("address_line2"),
    city: text(),
    state: text(),
    postalCode: text("postal_code"),
    country: text(),
    logoUrl: text("logo_url"),
    registrationState: text("registration_state"),
    /**
     * Built-in fields the workspace does not collect, per record type (e.g.
     * `{ "person": ["phone"] }`). Hidden fields leave forms and lists; stored
     * values are kept
     */
    hiddenFields: jsonb("hidden_fields")
      .$type<{ person?: string[]; company?: string[] }>()
      .default({})
      .notNull(),
    /**
     * Optional modules this workspace switched on (lib/modules/registry). Core
     * modules are always on and never listed
     */
    enabledModules: text("enabled_modules")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /**
     * Add the people who send a form on the workspace's Keystone sites to its
     * contacts (tagged `website`, without email consent). Off by default
     */
    peopleFromKeystoneForms: boolean("people_from_keystone_forms")
      .default(false)
      .notNull(),
    /**
     * Add the people who confirm a subscription to the workspace's Keystone
     * newsletter to its contacts (tagged `newsletter`, with email consent).
     * Off by default
     */
    peopleFromKeystoneNewsletter: boolean("people_from_keystone_newsletter")
      .default(false)
      .notNull(),
    /**
     * People from Keystone not added because a new contact would pass the
     * workspace's plan limit, and when that last happened (read-only), so the
     * setting can say so
     */
    peopleFromKeystoneSkipped: integer("people_from_keystone_skipped")
      .default(0)
      .notNull(),
    peopleFromKeystoneSkippedAt: timestamp("people_from_keystone_skipped_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * Add the people who confirm a sign-up through an email signup block on
     * the workspace's Blink pages to its contacts (tagged `blink`, with email
     * consent). Off by default
     */
    peopleFromBlinkSignups: boolean("people_from_blink_signups")
      .default(false)
      .notNull(),
    /**
     * Blink sign-ups not added because a new contact would pass the
     * workspace's plan limit, and when that last happened (read-only), so the
     * setting can say so
     */
    peopleFromBlinkSkipped: integer("people_from_blink_skipped")
      .default(0)
      .notNull(),
    peopleFromBlinkSkippedAt: timestamp("people_from_blink_skipped_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("org_settings_organization_id_idx").on(table.organizationId),
    check(
      "org_settings_hidden_fields_check",
      sql`jsonb_typeof(${table.hiddenFields}) = 'object'`,
    ),
  ],
);

export type InsertOrganizationSettings = InferInsertModel<
  typeof organizationSettingsTable
>;
export type SelectOrganizationSettings = InferSelectModel<
  typeof organizationSettingsTable
>;
