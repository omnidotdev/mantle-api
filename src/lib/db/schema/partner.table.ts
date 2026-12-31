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
import { companyTable } from "./company.table";
import { partnerProgramTable } from "./partnerProgram.table";
import { personTable } from "./person.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const PARTNER_STATUSES = [
  "applied",
  "approved",
  "paused",
  "removed",
] as const;
export const TAX_FORM_STATUSES = ["missing", "requested", "received"] as const;

/**
 * A partner in a program: a contact (person and/or company) who earns
 * commission on the sales their referral codes bring
 */
export const partnerTable = pgTable(
  "partner",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    programId: uuid("program_id")
      .notNull()
      .references(() => partnerProgramTable.id, { onDelete: "restrict" }),
    personId: uuid("person_id").references(() => personTable.id, {
      onDelete: "restrict",
    }),
    companyId: uuid("company_id").references(() => companyTable.id, {
      onDelete: "restrict",
    }),
    status: text()
      .$type<(typeof PARTNER_STATUSES)[number]>()
      .notNull()
      .default("approved"),
    /** First day sales count */
    startedOn: date("started_on", { mode: "string" })
      .notNull()
      .default(sql`current_date`),
    /**
     * Last day sales count: sales on this day still earn, later ones do not.
     * Set by the API to the removal day when a partner is removed without one
     */
    endedOn: date("ended_on", { mode: "string" }),
    /**
     * First day of the current pause, kept by the API while the status is
     * paused: sales from then on wait for review, and their pending
     * commissions are held until the owner resumes them or reverses them
     */
    pausedOn: date("paused_on", { mode: "string" }),
    /**
     * Why the partner is paused, required while paused so the owner can tell
     * the partner; cleared by the API when the pause ends
     */
    pauseReason: text("pause_reason"),
    /**
     * When the owner was reminded that the current pause reached 25 days, so
     * it is decided within the 30 days the partner agreement promises
     * (lib/partners/pauseReminder). Sent once per pause; cleared by the API
     * when the pause ends
     */
    pauseReminderSentAt: timestamp("pause_reminder_sent_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * The day they signed the partner agreement, set by an owner or admin.
     * Until then nothing is sent to them and no payment can be recorded
     */
    agreementSignedOn: date("agreement_signed_on", { mode: "string" }),
    /**
     * The Signet document of the onboarding request (the agreement and a W-9
     * in one signing request), set by sendPartnerOnboarding. Kept once
     * signed; cleared when Signet voids an unsigned request
     */
    onboardingDocumentId: text("onboarding_document_id"),
    /**
     * The day their welcome email (their code and link, from the program's
     * partner sender) was sent by dispatchPartner. Sent once
     */
    welcomeSentOn: date("welcome_sent_on", { mode: "string" }),
    /**
     * The day the owner dispatched them while their Etsy code was not live
     * yet: nothing is sent until the owner confirms the coupon exists in Etsy
     * and sends the held dispatch. Cleared once sent
     */
    dispatchHeldOn: date("dispatch_held_on", { mode: "string" }),
    /** The day the onboarding request was sent, cleared with its document */
    onboardingSentOn: date("onboarding_sent_on", { mode: "string" }),
    /**
     * The agreement sent to them for signing, exactly as Signet received it
     * (the cover document of their onboarding request). Kept once signed, so
     * the partner page always shows what they agreed to even after the
     * program's terms change; cleared when Signet voids an unsigned request
     */
    agreementText: text("agreement_text"),
    /** Hex SHA-256 of the agreement text, to tell agreements apart */
    agreementSha256: text("agreement_sha256"),
    /**
     * The agreement's version label, from a `Version ...` line in its text,
     * null when it has none
     */
    agreementVersion: text("agreement_version"),
    /** The program's terms version the agreement sent was filled from */
    agreementTermsVersion: integer("agreement_terms_version"),
    /** When the agreement was sent to Signet */
    agreementSentAt: timestamp("agreement_sent_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * The idempotency key of an onboarding send Signet has not confirmed (it
     * timed out or failed in transit), so a retry or the reconcile job finds
     * the document it may have created instead of sending a second. Cleared
     * once the document is recorded or Signet refused the send
     */
    onboardingRequestKey: text("onboarding_request_key"),
    /**
     * The day the partner finished their part of the onboarding request (the
     * agreement and the W-9), so it waits for the owner's countersignature.
     * Set by Signet's signature event; cleared with the document
     */
    onboardingPartnerSignedOn: date("onboarding_partner_signed_on", {
      mode: "string",
    }),
    /**
     * The day their agreement was signed by both sides, while their guide is
     * still to be emailed to them; cleared once it is sent
     */
    guideDueOn: date("guide_due_on", { mode: "string" }),
    /**
     * The day their tax form was received through Signet. No value from the
     * form (such as a TIN) is ever stored in Mantle
     */
    taxFormReceivedOn: date("tax_form_received_on", { mode: "string" }),
    /** The signed form in Signet, which only workspace members can open */
    taxFormUrl: text("tax_form_url"),
    /** How they are paid, e.g. PayPal (details stay outside Mantle) */
    payoutMethod: text("payout_method"),
    taxFormStatus: text("tax_form_status")
      .$type<(typeof TAX_FORM_STATUSES)[number]>()
      .notNull()
      .default("missing"),
    /** Their own buyer ids on a channel, so their own orders go to review */
    ownBuyerIds: text("own_buyer_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Highest approved sales reached, so a level is never lost */
    levelSales: numeric("level_sales", { precision: 12, scale: 2 })
      .notNull()
      .default("0"),
    notes: text(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_organization_id_idx").on(table.organizationId),
    index("partner_program_id_idx").on(table.programId),
    index("partner_person_id_idx").on(table.personId),
    index("partner_company_id_idx").on(table.companyId),
    index("partner_onboarding_document_id_idx").on(table.onboardingDocumentId),
    uniqueIndex("partner_program_person_idx").on(
      table.programId,
      table.personId,
    ),
    check(
      "partner_party_check",
      sql`${table.personId} is not null or ${table.companyId} is not null`,
    ),
    check(
      "partner_status_check",
      sql`${table.status} in ('applied','approved','paused','removed')`,
    ),
    check(
      "partner_tax_form_status_check",
      sql`${table.taxFormStatus} in ('missing','requested','received')`,
    ),
    check(
      "partner_dates_check",
      sql`${table.endedOn} is null or ${table.endedOn} >= ${table.startedOn}`,
    ),
    check(
      "partner_pause_reason_check",
      sql`${table.status} <> 'paused' or length(trim(coalesce(${table.pauseReason}, ''))) > 0`,
    ),
    check("partner_level_sales_check", sql`${table.levelSales} >= 0`),
  ],
);

export type InsertPartner = InferInsertModel<typeof partnerTable>;
export type SelectPartner = InferSelectModel<typeof partnerTable>;
