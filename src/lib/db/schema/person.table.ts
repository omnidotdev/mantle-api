import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

export const personTable = pgTable(
  "person",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    firstName: text("first_name").notNull(),
    /** Optional: only used where a full legal name is written out, such as agreements */
    middleName: text("middle_name"),
    /** Optional: many contacts go by one name, and desks or inboxes have none */
    lastName: text("last_name").default("").notNull(),
    emails: text().array(),
    phone: text(),
    internal: boolean().default(false).notNull(),
    emailConsent: boolean("email_consent").default(false).notNull(),
    /**
     * When email consent last changed, so a late event about an older consent
     * (a delayed sign-up after an unsubscribe) never overrides a newer one
     */
    emailConsentChangedAt: timestamp("email_consent_changed_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    avatarUrl: text("avatar_url"),
    tags: text().array(),
    notes: text(),
    /** The contact who referred this one, so the network can show where clients come from */
    referredById: uuid("referred_by_id").references(
      (): AnyPgColumn => personTable.id,
      { onDelete: "set null" },
    ),
    /** Values of the workspace's custom fields, keyed by field id */
    customFields: jsonb("custom_fields")
      .$type<Record<string, unknown>>()
      .default({})
      .notNull(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("person_organization_id_idx").on(table.organizationId),
    index("person_emails_idx").on(table.emails),
    index("person_referred_by_id_idx").on(table.referredById),
    check(
      "person_referred_by_not_self_check",
      sql`${table.referredById} is null or ${table.referredById} <> ${table.id}`,
    ),
  ],
);

export type InsertPerson = InferInsertModel<typeof personTable>;
export type SelectPerson = InferSelectModel<typeof personTable>;
