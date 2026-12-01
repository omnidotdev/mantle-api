import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * One email sent to a chosen set of contacts (e.g. a launch pitch to press),
 * delivered through the workspace's Herald connection. The subject and bodies
 * are Handlebars templates; each recipient's variables (first name, company,
 * ...) are merged in by Herald at send time
 */
export const emailCampaignTable = pgTable(
  "email_campaign",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    name: text().notNull(),
    /** `Display Name <address@domain>`; the domain must be verified in Herald */
    fromAddress: text("from_address").notNull(),
    replyTo: text("reply_to"),
    subject: text().notNull(),
    html: text().notNull().default(""),
    text: text().notNull().default(""),
    /**
     * `draft` until sent, `scheduled` while waiting for `scheduledAt`, then
     * `sending` and `sent`; set by the server only
     */
    status: text().notNull().default("draft"),
    /** When a scheduled campaign goes out */
    scheduledAt: timestamp("scheduled_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    sentAt: timestamp("sent_at", {
      precision: 6,
      mode: "string",
      withTimezone: true,
    }),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("email_campaign_organization_id_idx").on(table.organizationId),
    check(
      "email_campaign_status_check",
      sql`${table.status} in ('draft', 'scheduled', 'sending', 'sent')`,
    ),
  ],
);

export type InsertEmailCampaign = InferInsertModel<typeof emailCampaignTable>;
export type SelectEmailCampaign = InferSelectModel<typeof emailCampaignTable>;
