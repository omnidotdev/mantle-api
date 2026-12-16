import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { partnerTable } from "./partner.table";
import { partnerProgramTable } from "./partnerProgram.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * How commission is figured: a program's default rule (no partner), or a
 * partner's own rule, which overrides it. Exactly one of a fixed `rate` or
 * `levels` is set
 */
export const commissionRuleTable = pgTable(
  "commission_rule",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    programId: uuid("program_id")
      .notNull()
      .references(() => partnerProgramTable.id, { onDelete: "cascade" }),
    partnerId: uuid("partner_id").references(() => partnerTable.id, {
      onDelete: "cascade",
    }),
    kind: text().$type<"percent">().notNull().default("percent"),
    /** Fixed rate as a fraction, e.g. 0.1500 for 15% */
    rate: numeric({ precision: 5, scale: 4 }),
    /** Rates by approved sales in dollars, lowest first, starting at 0 */
    levels: jsonb().$type<{ from: number; rate: number }[]>(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("commission_rule_organization_id_idx").on(table.organizationId),
    uniqueIndex("commission_rule_program_default_idx")
      .on(table.programId)
      .where(sql`${table.partnerId} is null`),
    uniqueIndex("commission_rule_partner_idx")
      .on(table.partnerId)
      .where(sql`${table.partnerId} is not null`),
    check("commission_rule_kind_check", sql`${table.kind} = 'percent'`),
    check(
      "commission_rule_one_of_check",
      sql`(${table.rate} is null) <> (${table.levels} is null)`,
    ),
    check(
      "commission_rule_rate_check",
      sql`${table.rate} is null or (${table.rate} > 0 and ${table.rate} <= 1)`,
    ),
    check(
      "commission_rule_levels_check",
      sql`${table.levels} is null or jsonb_typeof(${table.levels}) = 'array'`,
    ),
  ],
);

export type InsertCommissionRule = InferInsertModel<typeof commissionRuleTable>;
export type SelectCommissionRule = InferSelectModel<typeof commissionRuleTable>;
