import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { personTable } from "./person.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Something that happened with a contact elsewhere in Omni, shown on the
 * contact as where they came from. A reference only: the record stays in the
 * product that owns it, and the app reads it from there to show it. Written
 * only by Mantle's event webhooks (read-only in GraphQL), and deleted with the
 * contact:
 * - `keystone.form`: they sent a form on one of the workspace's Keystone sites
 *   (`source_id` is the submission in the site's inbox, `site_id` the site,
 *   `form_name` the form). The message is read live from Keystone, never kept
 * - `keystone.newsletter`: they confirmed a subscription to the workspace's
 *   Keystone newsletter (`source_id` is the Herald contact)
 * - `blink.signup`: they confirmed a sign-up through an email signup block on
 *   one of the workspace's Blink pages (`source_id` is the Herald contact)
 */
export const personActivityTable = pgTable(
  "person_activity",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    source: text().notNull(),
    /** The record in the product that owns it, e.g. the Keystone submission */
    sourceId: text("source_id").notNull(),
    /** The Keystone site, for a form message */
    siteId: text("site_id"),
    /** The form's name, for a form message */
    formName: text("form_name"),
    occurredAt: timestamp("occurred_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("person_activity_person_id_occurred_at_idx").on(
      table.personId,
      table.occurredAt,
    ),
    index("person_activity_organization_id_idx").on(table.organizationId),
    check(
      "person_activity_source_check",
      sql`${table.source} in ('keystone.form', 'keystone.newsletter', 'blink.signup')`,
    ),
  ],
);

export type InsertPersonActivity = InferInsertModel<typeof personActivityTable>;
export type SelectPersonActivity = InferSelectModel<typeof personActivityTable>;
