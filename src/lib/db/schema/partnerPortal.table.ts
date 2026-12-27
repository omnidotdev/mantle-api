import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { partnerTable } from "./partner.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

const timestamptz = (name: string) =>
  timestamp(name, { precision: 6, mode: "string", withTimezone: true });

/**
 * A one-time code emailed to a partner to sign in to their dashboard
 * (lib/partners/portal). Only a keyed hash of it is stored
 */
export const partnerPortalCodeTable = pgTable(
  "partner_portal_code",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    /** Wrong guesses so far; the code stops working at the limit */
    attempts: integer().notNull().default(0),
    expiresAt: timestamptz("expires_at").notNull(),
    usedAt: timestamptz("used_at"),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("partner_portal_code_partner_id_idx").on(
      table.partnerId,
      table.createdAt,
    ),
    index("partner_portal_code_organization_id_idx").on(table.organizationId),
  ],
);

/**
 * A partner signed in to their dashboard. Only a hash of the session token
 * is stored
 */
export const partnerPortalSessionTable = pgTable(
  "partner_portal_session",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("partner_portal_session_token_hash_idx").on(table.tokenHash),
    index("partner_portal_session_partner_id_idx").on(table.partnerId),
    index("partner_portal_session_organization_id_idx").on(
      table.organizationId,
    ),
  ],
);

export const PARTNER_CODE_REQUEST_STATUSES = [
  "new",
  "approved",
  "declined",
  "cancelled",
] as const;

/**
 * A partner asking for a different code, from their dashboard. Approving it
 * adds the new code beside the old one, which keeps working, so links they
 * already posted still count
 */
export const partnerCodeRequestTable = pgTable(
  "partner_code_request",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    partnerId: uuid("partner_id")
      .notNull()
      .references(() => partnerTable.id, { onDelete: "cascade" }),
    /** The code asked for, uppercase */
    code: text().notNull(),
    status: text()
      .$type<(typeof PARTNER_CODE_REQUEST_STATUSES)[number]>()
      .notNull()
      .default("new"),
    reviewedAt: timestamptz("reviewed_at"),
    /** User id of whoever approved or declined it */
    reviewedBy: text("reviewed_by"),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    // One open request per partner
    uniqueIndex("partner_code_request_open_idx")
      .on(table.partnerId)
      .where(sql`${table.status} = 'new'`),
    index("partner_code_request_partner_id_idx").on(table.partnerId),
    index("partner_code_request_organization_id_idx").on(table.organizationId),
    index("partner_code_request_status_idx").on(table.status),
    check(
      "partner_code_request_code_check",
      sql`${table.code} ~ '^[A-Z0-9]{2,20}$'`,
    ),
    check(
      "partner_code_request_status_check",
      sql`${table.status} in ('new','approved','declined','cancelled')`,
    ),
  ],
);

export type InsertPartnerPortalCode = InferInsertModel<
  typeof partnerPortalCodeTable
>;
export type SelectPartnerPortalCode = InferSelectModel<
  typeof partnerPortalCodeTable
>;
export type InsertPartnerPortalSession = InferInsertModel<
  typeof partnerPortalSessionTable
>;
export type SelectPartnerPortalSession = InferSelectModel<
  typeof partnerPortalSessionTable
>;
export type InsertPartnerCodeRequest = InferInsertModel<
  typeof partnerCodeRequestTable
>;
export type SelectPartnerCodeRequest = InferSelectModel<
  typeof partnerCodeRequestTable
>;
