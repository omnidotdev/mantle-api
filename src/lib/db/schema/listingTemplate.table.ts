import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Channel-specific listing fields by provider, e.g.
 * `{ etsy: { taxonomyId: 1027, shippingProfileId: 195041399355, shopSection: "Wall Art" } }`
 */
export type ListingChannelDefaults = Record<string, Record<string, unknown>>;

/**
 * Shared sales channel copy for a group of similar products (12 zodiac
 * keychains, 8 wall art pieces). `description` is a body with
 * `{{placeholders}}`: `{{name}}` (the product's name), `{{description}}` (the
 * product's own description, its product-specific intro) and any key in the
 * product's `template_fields`. A product that names a template is pushed to
 * its channels with the rendered copy (see lib/listingTemplates), so changing
 * the template and syncing updates every listing that uses it.
 *
 * `tags` are rendered too and follow the product's own tags; `materials`, when
 * set, replace the listing's materials; `channel_defaults` are channel-specific
 * fields new drafts are created with (over the connection's listing defaults)
 * plus `shopSection`, the name of the shop section listings belong in
 */
export const listingTemplateTable = pgTable(
  "listing_template",
  {
    id: generateDefaultId(),
    organizationId: text("organization_id").notNull(),
    name: text().notNull(),
    description: text().notNull(),
    tags: jsonb().$type<string[]>().notNull().default([]),
    materials: jsonb().$type<string[]>(),
    channelDefaults: jsonb("channel_defaults")
      .$type<ListingChannelDefaults>()
      .notNull()
      .default({}),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    index("listing_template_organization_id_idx").on(table.organizationId),
    uniqueIndex("listing_template_organization_id_name_idx").on(
      table.organizationId,
      table.name,
    ),
    check(
      "listing_template_tags_check",
      sql`jsonb_typeof(${table.tags}) = 'array' and not jsonb_path_exists(${table.tags}, '$[*] ? (@.type() != "string")')`,
    ),
    check(
      "listing_template_materials_check",
      sql`${table.materials} is null or (jsonb_typeof(${table.materials}) = 'array' and not jsonb_path_exists(${table.materials}, '$[*] ? (@.type() != "string")'))`,
    ),
    check(
      "listing_template_channel_defaults_check",
      sql`jsonb_typeof(${table.channelDefaults}) = 'object'`,
    ),
  ],
);

export type InsertListingTemplate = InferInsertModel<
  typeof listingTemplateTable
>;
export type SelectListingTemplate = InferSelectModel<
  typeof listingTemplateTable
>;
