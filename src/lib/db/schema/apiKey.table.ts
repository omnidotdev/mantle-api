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

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * A workspace's API key for machines (e.g. Herald reading the people a
 * Mantle-backed audience resolves to, or a fulfillment service reading orders). Scoped to one workspace and to the
 * listed scopes only. The secret is shown once at creation; only its peppered
 * hash is kept, so a leaked database does not leak usable keys
 */
export const apiKeyTable = pgTable(
  "api_key",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    name: text().notNull(),
    /** The key's first characters (e.g. `mk_AbC123`), to tell keys apart */
    prefix: text().notNull(),
    /** HMAC-SHA256 of the key under the server pepper, hex */
    keyHash: text("key_hash").notNull(),
    /**
     * What the key may do (lib/apiKeys). Known scopes are checked on
     * creation, so a new scope needs no migration
     */
    scopes: text().array().notNull().default(sql`'{people:read}'::text[]`),
    /**
     * The partner a site key serves (`partners:feed`, the partner's product
     * feed and nothing else). Set only on such a key, and a key with it has
     * that scope alone; it goes with its partner
     */
    partnerId: uuid("partner_id").references(() => partnerTable.id, {
      onDelete: "cascade",
    }),
    createdAt: generateDefaultDate(),
    lastUsedAt: timestamp("last_used_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    /** Set when revoked; a revoked key is refused */
    revokedAt: timestamp("revoked_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("api_key_key_hash_idx").on(table.keyHash),
    index("api_key_organization_id_idx").on(table.organizationId),
    index("api_key_partner_id_idx").on(table.partnerId),
    check(
      "api_key_name_check",
      sql`length(trim(${table.name})) between 1 and 80`,
    ),
    check("api_key_scopes_check", sql`cardinality(${table.scopes}) > 0`),
    check(
      "api_key_partner_feed_check",
      sql`(${table.partnerId} is not null) = ('partners:feed' = any(${table.scopes})) and (${table.partnerId} is null or ${table.scopes} = '{partners:feed}'::text[])`,
    ),
  ],
);

export type InsertApiKey = InferInsertModel<typeof apiKeyTable>;
export type SelectApiKey = InferSelectModel<typeof apiKeyTable>;
