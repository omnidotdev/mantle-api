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
import { partnerTable } from "./partner.table";
import { partnerProgramTable } from "./partnerProgram.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const PARTNER_APPLICATION_STATUSES = [
  "new",
  "approved",
  "declined",
] as const;

/**
 * Someone asking to join a workspace's partner program, from a "Become a
 * partner" form on the brand's site (posted with a `partners:apply` key).
 * Never approved on its own: an owner or admin approves (which adds them as
 * a partner, sending nothing) or declines (which sends nothing either)
 */
export const partnerApplicationTable = pgTable(
  "partner_application",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    /** The program applied to; the workspace's program when it has one */
    programId: uuid("program_id").references(() => partnerProgramTable.id, {
      onDelete: "set null",
    }),
    name: text().notNull(),
    /** Lowercased */
    email: text().notNull(),
    /** Where they post: profile or channel links, as given */
    channels: text().array().notNull().default(sql`'{}'::text[]`),
    /** Their audience as they describe it, e.g. 12k on Instagram */
    audienceSize: text("audience_size"),
    /** Why they want to join */
    message: text(),
    /** Where the application came from, e.g. matterforge.io */
    source: text(),
    status: text()
      .$type<(typeof PARTNER_APPLICATION_STATUSES)[number]>()
      .notNull()
      .default("new"),
    /** The partner an approval added (or found) */
    partnerId: uuid("partner_id").references(() => partnerTable.id, {
      onDelete: "set null",
    }),
    /** When it was approved or declined, and by whom */
    reviewedAt: timestamp("reviewed_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    reviewedBy: text("reviewed_by"),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_application_organization_id_idx").on(table.organizationId),
    index("partner_application_program_id_idx").on(table.programId),
    index("partner_application_partner_id_idx").on(table.partnerId),
    index("partner_application_organization_email_idx").on(
      table.organizationId,
      table.email,
    ),
    check(
      "partner_application_status_check",
      sql`${table.status} in ('new','approved','declined')`,
    ),
    check(
      "partner_application_name_check",
      sql`length(trim(${table.name})) between 1 and 200`,
    ),
    check(
      "partner_application_email_check",
      sql`length(${table.email}) between 3 and 254 and ${table.email} = lower(${table.email})`,
    ),
    check(
      "partner_application_channels_check",
      sql`cardinality(${table.channels}) <= 10`,
    ),
    check(
      "partner_application_audience_size_check",
      sql`${table.audienceSize} is null or length(${table.audienceSize}) <= 200`,
    ),
    check(
      "partner_application_message_check",
      sql`${table.message} is null or length(${table.message}) <= 5000`,
    ),
  ],
);

export type InsertPartnerApplication = InferInsertModel<
  typeof partnerApplicationTable
>;
export type SelectPartnerApplication = InferSelectModel<
  typeof partnerApplicationTable
>;
