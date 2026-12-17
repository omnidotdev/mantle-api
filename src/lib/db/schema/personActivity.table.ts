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
 * contact as where they came from. Written only by Mantle's event webhooks
 * (read-only in GraphQL), and deleted with the contact:
 * - `keystone_form`: they sent a form on one of the workspace's Keystone
 *   sites (`source_name` is the site, `form_name` the form, `message` what
 *   they wrote)
 * - `keystone_newsletter`: they confirmed a subscription to the workspace's
 *   Keystone newsletter
 *
 * `dedupe_key` names the event it came from (e.g. the Keystone submission or
 * the Herald contact), so a redelivered event changes nothing
 */
export const personActivityTable = pgTable(
  "person_activity",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => personTable.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    /** The record it came from in the other product, e.g. the Keystone site id */
    sourceId: text("source_id"),
    /** That record's name when it happened, e.g. the site's name */
    sourceName: text("source_name"),
    /** The form's name, for a form message */
    formName: text("form_name"),
    message: text(),
    dedupeKey: text("dedupe_key").notNull(),
    occurredAt: timestamp("occurred_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }).notNull(),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("person_activity_organization_id_dedupe_key_idx").on(
      table.organizationId,
      table.dedupeKey,
    ),
    index("person_activity_person_id_occurred_at_idx").on(
      table.personId,
      table.occurredAt,
    ),
    index("person_activity_organization_id_idx").on(table.organizationId),
    check(
      "person_activity_kind_check",
      sql`${table.kind} in ('keystone_form', 'keystone_newsletter')`,
    ),
  ],
);

export type InsertPersonActivity = InferInsertModel<typeof personActivityTable>;
export type SelectPersonActivity = InferSelectModel<typeof personActivityTable>;
