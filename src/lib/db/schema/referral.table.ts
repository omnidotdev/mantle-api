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
import { referralCodeTable } from "./referralCode.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Why a referral earns nothing: the partner referred themselves, their code
 * was switched off, or they were not an approved partner that day (not
 * approved yet, removed, or outside their dates). `partner_paused` is no
 * longer recorded: a sign-up during a pause is credited, and referrals kept
 * with it earlier earn like credited ones
 */
export const REFERRAL_UNCREDITED_REASONS = [
  "self_referral",
  "code_inactive",
  "partner_paused",
  "partner_inactive",
] as const;

const timestamptz = (name: string) =>
  timestamp(name, { precision: 6, mode: "string", withTimezone: true });

/**
 * A customer who signed up through a partner's referral link (Partners
 * module), as the identity provider reported it (`gatekeeper.user.referred`,
 * lib/partners/omniReferrals). One per user and workspace: the first referral
 * stands. Their paid invoices become conversions while the program's
 * recurring window, counted from `first_paid_at`, is open. A referral with an
 * `uncredited_reason`, or whose partner is gone, earns nothing. Holds the
 * user's id and a hash of their email (for self-referral) only, never the
 * address. When the user deletes their account, a referral that earned
 * nothing is deleted, and one that did keeps its commission records with
 * `user_id` replaced by `deleted:<referral id>` and no email hash
 * (`gatekeeper.user.deleted`, through the IdP webhook). Written only by the
 * referral and IdP webhooks: read-only over the generated CRUD
 */
export const referralTable = pgTable(
  "referral",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    /** The referred user's id at the identity provider */
    userId: text("user_id").notNull(),
    /** The partner whose code it was; cleared if the partner is deleted */
    partnerId: uuid("partner_id").references(() => partnerTable.id, {
      onDelete: "set null",
    }),
    referralCodeId: uuid("referral_code_id").references(
      () => referralCodeTable.id,
      { onDelete: "set null" },
    ),
    /** The code as the link carried it (lowercase), kept if the code goes */
    code: text().notNull(),
    /** Hex SHA-256 of the user's lowercased, trimmed email */
    emailSha256: text("email_sha256"),
    referredAt: timestamptz("referred_at").notNull(),
    /** When their first invoice with a commissionable amount was paid */
    firstPaidAt: timestamptz("first_paid_at"),
    uncreditedReason:
      text("uncredited_reason").$type<
        (typeof REFERRAL_UNCREDITED_REASONS)[number]
      >(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("referral_organization_user_idx").on(
      table.organizationId,
      table.userId,
    ),
    index("referral_partner_id_idx").on(table.partnerId),
    index("referral_referral_code_id_idx").on(table.referralCodeId),
    check("referral_code_check", sql`${table.code} ~ '^[a-z0-9-]{2,40}$'`),
    check(
      "referral_email_sha256_check",
      sql`${table.emailSha256} is null or ${table.emailSha256} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "referral_uncredited_reason_check",
      sql`${table.uncreditedReason} is null or ${table.uncreditedReason} in ('self_referral','code_inactive','partner_paused','partner_inactive')`,
    ),
  ],
);

export type InsertReferral = InferInsertModel<typeof referralTable>;
export type SelectReferral = InferSelectModel<typeof referralTable>;
