import { pgTable, primaryKey, text } from "drizzle-orm/pg-core";

import { generateDefaultDate } from "lib/db/util";

import type { InferInsertModel } from "drizzle-orm";

/**
 * The events from other Omni products a workspace's people were already
 * changed for (e.g. `keystone.form:<submission id>`), so a redelivered or
 * replayed event changes nothing. Holds only the event's key, no personal data,
 * and is deliberately not tied to the contact: deleting a contact (an erasure
 * request included) keeps the receipt, so a replay can never bring them back.
 * Removed only with the workspace. Never exposed in GraphQL
 */
export const eventReceiptTable = pgTable(
  "event_receipt",
  {
    organizationId: text("organization_id").notNull(),
    eventKey: text("event_key").notNull(),
    createdAt: generateDefaultDate(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.eventKey] })],
);

export type InsertEventReceipt = InferInsertModel<typeof eventReceiptTable>;
