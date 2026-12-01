import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";
import { emailCampaignTable } from "./emailCampaign.table";
import { personTable } from "./person.table";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

const at = (name: string) =>
  timestamp(name, { precision: 6, mode: "string", withTimezone: true });

/**
 * One contact on a campaign, and what happened to the email sent to them.
 * Delivery and engagement come back from Herald's webhooks; a reply lands in
 * the sender's own mailbox, so it is marked here by hand
 */
export const emailRecipientTable = pgTable(
  "email_recipient",
  {
    id: generateDefaultId(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => emailCampaignTable.id, { onDelete: "cascade" }),
    // The contact may be deleted later; the send record stays
    personId: uuid("person_id").references(() => personTable.id, {
      onDelete: "set null",
    }),
    email: text().notNull(),
    /** Merge variables for this recipient (firstName, agency, ...) */
    variables: jsonb().$type<Record<string, string>>().default({}).notNull(),
    /**
     * `pending` until sent; then Herald's lifecycle: `queued`, `delivered`,
     * `bounced`, `complained`, or `failed` when the send was refused
     */
    status: text().notNull().default("pending"),
    heraldMessageId: text("herald_message_id"),
    error: text(),
    sentAt: at("sent_at"),
    deliveredAt: at("delivered_at"),
    openedAt: at("opened_at"),
    openCount: integer("open_count").default(0).notNull(),
    clickedAt: at("clicked_at"),
    repliedAt: at("replied_at"),
    createdAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("email_recipient_campaign_id_idx").on(table.campaignId),
    index("email_recipient_person_id_idx").on(table.personId),
    uniqueIndex("email_recipient_herald_message_id_idx").on(
      table.heraldMessageId,
    ),
    uniqueIndex("email_recipient_campaign_id_email_idx").on(
      table.campaignId,
      table.email,
    ),
    check(
      "email_recipient_status_check",
      sql`${table.status} in ('pending', 'queued', 'delivered', 'bounced', 'complained', 'failed')`,
    ),
  ],
);

export type InsertEmailRecipient = InferInsertModel<typeof emailRecipientTable>;
export type SelectEmailRecipient = InferSelectModel<typeof emailRecipientTable>;
