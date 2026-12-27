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
import { partnerTable } from "./partner.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Where a code is used: an Etsy coupon, a Halo discount code, or a referral
 * link (a program with a link site and no Etsy shop, e.g. Omni's own), whose
 * code lives in Mantle alone and stops earning the moment it is switched off
 */
export const REFERRAL_CODE_CHANNELS = ["etsy", "halo", "link"] as const;

/**
 * A partner's referral code on a sales channel (an Etsy coupon code, a Halo
 * discount code, or the code a referral link carries). Codes are uppercase
 * and unique per workspace, and a code orders used stays
 * with its partner for good (lib/partners/codes). Etsy has no coupon API, so
 * once a code stops earning (switched off, or its partner paused, removed or
 * ended) its Etsy coupon is listed to turn off until the owner confirms it is
 * off (`etsy_coupon_off_at`). A code Mantle made (approving a partner
 * application) waits as a coupon to create in Etsy until the owner confirms
 * it is live (`etsy_coupon_pending`), so no partner is sent a dead code.
 * A Halo code is handled the same way through the same columns: Mantle
 * creates no Halo discount yet, so the owner creates it in Halo, and turns
 * it off there, by hand. A link code has nothing to create or turn off
 * anywhere else, so it is never listed for either
 */
export const referralCodeTable = pgTable(
  "referral_code",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "cascade" }),
    code: text().notNull(),
    channel: text()
      .$type<(typeof REFERRAL_CODE_CHANNELS)[number]>()
      .notNull()
      .default("etsy"),
    active: boolean().notNull().default(true),
    /**
     * Set when Mantle made the code for an Etsy program: its coupon still has
     * to be created in Etsy. The owner clears it once the coupon is live
     */
    etsyCouponPending: boolean("etsy_coupon_pending").notNull().default(false),
    /** When the owner confirmed its Etsy coupon is turned off */
    etsyCouponOffAt: timestamp("etsy_coupon_off_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /**
     * Orders that used the code after it stopped earning (switched off, or
     * after its partner's end date), by external order id, with each sale
     * date. Kept by the import only, never stored as conversions
     */
    lateUses: jsonb("late_uses")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("referral_code_partner_id_idx").on(table.partnerId),
    uniqueIndex("referral_code_organization_code_idx").on(
      table.organizationId,
      table.code,
    ),
    check("referral_code_code_check", sql`${table.code} ~ '^[A-Z0-9]{1,20}$'`),
    check(
      "referral_code_channel_check",
      sql`${table.channel} in ('etsy','halo','link')`,
    ),
    check(
      "referral_code_late_uses_check",
      sql`jsonb_typeof(${table.lateUses}) = 'object'`,
    ),
  ],
);

export type InsertReferralCode = InferInsertModel<typeof referralCodeTable>;
export type SelectReferralCode = InferSelectModel<typeof referralCodeTable>;
