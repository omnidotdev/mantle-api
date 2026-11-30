import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * A named, shared view of a workspace's people or companies (e.g. "Press",
 * "Investors"): the search, filters, and sort a list opens with. Views are
 * saved filters, not copies, so a record shows up in every view it matches
 */
export const savedViewTable = pgTable(
  "saved_view",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    /** `person` or `company` */
    entity: text().notNull(),
    name: text().notNull(),
    /** The list's search params: search, type, fields, sortBy, sortDir */
    filters: jsonb()
      .$type<Record<string, string>>()
      .default({})
      .notNull(),
    position: integer().default(0).notNull(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("saved_view_organization_id_idx").on(table.organizationId),
    uniqueIndex("saved_view_organization_id_entity_name_idx").on(
      table.organizationId,
      table.entity,
      table.name,
    ),
    check(
      "saved_view_entity_check",
      sql`${table.entity} in ('person', 'company')`,
    ),
    check(
      "saved_view_name_check",
      sql`length(trim(${table.name})) between 1 and 80`,
    ),
  ],
);

export type InsertSavedView = InferInsertModel<typeof savedViewTable>;
export type SelectSavedView = InferSelectModel<typeof savedViewTable>;
