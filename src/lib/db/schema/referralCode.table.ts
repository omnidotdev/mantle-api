import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { partnerTable } from "./partner.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

export const REFERRAL_CODE_CHANNELS = ["etsy"] as const;

/**
 * A partner's referral code on a sales channel (an Etsy coupon code today).
 * Codes are uppercase and unique per workspace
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
    check("referral_code_channel_check", sql`${table.channel} in ('etsy')`),
  ],
);

export type InsertReferralCode = InferInsertModel<typeof referralCodeTable>;
export type SelectReferralCode = InferSelectModel<typeof referralCodeTable>;
