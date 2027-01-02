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
  "invited",
  "new",
  "approved",
  "declined",
] as const;

/**
 * Someone asking to join a workspace's partner program, from a "Become a
 * partner" form on the brand's site (posted with a `partners:apply` key), or
 * invited by an owner or admin (`invited`, becoming `new` once they signed in
 * and filled in their details on the partner site, see lib/partners/invites).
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
    /** When an invite's link stops working; null for an application */
    expiresAt: timestamp("expires_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * When an invited person signed in, which proved `email`, and sent their
     * details: `name` is then their legal name, and they confirmed they are
     * 18 or older, a US taxpayer, and can be paid by `payout_method`
     */
    confirmedAt: timestamp("confirmed_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /** The address invited, when they signed in with a different one */
    invitedEmail: text("invited_email"),
    /** The code they would like */
    wantedCode: text("wanted_code"),
    /** How they will be paid, e.g. Zelle (details stay outside Mantle) */
    payoutMethod: text("payout_method"),
    /** The partner an approval added (or found) */
    partnerId: uuid("partner_id").references(() => partnerTable.id, {
      onDelete: "set null",
    }),
    /** When the owner was emailed that it waits for review */
    reviewNotifiedAt: timestamp("review_notified_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /** When it was approved or declined, and by whom */
    reviewedAt: timestamp("reviewed_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    reviewedBy: text("reviewed_by"),
    /** Why it was declined, for the workspace only; never sent to them */
    declineNote: text("decline_note"),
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
      sql`${table.status} in ('invited','new','approved','declined')`,
    ),
    check(
      "partner_application_invite_check",
      sql`${table.status} <> 'invited' or ${table.expiresAt} is not null`,
    ),
    check(
      "partner_application_wanted_code_check",
      sql`${table.wantedCode} is null or ${table.wantedCode} ~ '^[A-Z0-9]{2,20}$'`,
    ),
    check(
      "partner_application_payout_method_check",
      sql`${table.payoutMethod} is null or length(${table.payoutMethod}) between 1 and 60`,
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
    check(
      "partner_application_decline_note_check",
      sql`${table.declineNote} is null or length(${table.declineNote}) between 1 and 1000`,
    ),
  ],
);

export type InsertPartnerApplication = InferInsertModel<
  typeof partnerApplicationTable
>;
export type SelectPartnerApplication = InferSelectModel<
  typeof partnerApplicationTable
>;
