import {
  renderProductListing,
  templateSection,
} from "lib/listingTemplates/render";
import { capTags, toChannelVariants } from "./push";

import type { SelectListingTemplate } from "lib/db/schema/listingTemplate.table";
import type { SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductVariant } from "lib/db/schema/productVariant.table";
import type { ChannelListingDraft } from "./types";

/**
 * Listing fields a new draft inherits when the connection's
 * `syncConfig.listingDefaults` does not set them: the value most of the
 * workspace's existing listings share (one shop usually has one shipping
 * profile, one processing profile, one maker)
 */
const INHERITED_FIELDS = [
  "whoMade",
  "whenMade",
  "taxonomyId",
  "shippingProfileId",
  "returnPolicyId",
  "readinessStateId",
  "isSupply",
  "materials",
];

/**
 * Listing fields a draft takes only from the connection's or template's
 * defaults: the package weight and size differ per design, so another
 * listing's values would quote the wrong shipping
 */
const DEFAULT_ONLY_FIELDS = [
  "itemWeight",
  "itemWeightUnit",
  "itemLength",
  "itemWidth",
  "itemHeight",
  "itemDimensionsUnit",
];

const mostCommon = (values: unknown[]): unknown => {
  const counts = new Map<string, { value: unknown; count: number }>();
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const key = JSON.stringify(value);
    const entry = counts.get(key) ?? { value, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count)[0]?.value;
};

/**
 * A channel draft for a Mantle product with no listing yet. Returns the draft,
 * which fields were inherited from other listings rather than set in the
 * connection's (or template's) defaults, the shop section name the draft
 * belongs in (for the caller to resolve to the channel's id) and warnings.
 *
 * A product with a listing template gets the rendered description and tags
 * (capped to `maxTags`), the template's materials when set, and the
 * template's `channel_defaults[provider]` over the connection's listing
 * defaults. Throws when the template cannot be rendered
 */
export const buildDraft = ({
  product,
  variants,
  listingDefaults = {},
  linkMetadata,
  provider,
  template = null,
  maxTags,
}: {
  product: SelectProduct;
  variants: SelectProductVariant[];
  listingDefaults?: Record<string, unknown>;
  /** Metadata of the workspace's existing links on this channel */
  linkMetadata: Array<Record<string, unknown>>;
  /** The channel's provider name, for the template's channel defaults */
  provider?: string;
  /** The product's listing template, when it names one */
  template?: SelectListingTemplate | null;
  /** Most tags the channel takes */
  maxTags?: number;
}): {
  draft: ChannelListingDraft;
  inherited: string[];
  section: string | null;
  warnings: string[];
} => {
  const rendered = renderProductListing(product, template);
  const defaults: Record<string, unknown> = {
    ...listingDefaults,
    ...(rendered && provider ? rendered.channelDefaults[provider] : {}),
  };
  const metadata: Record<string, unknown> = {};
  const inherited: string[] = [];
  const warnings: string[] = [];

  for (const field of INHERITED_FIELDS) {
    if (defaults[field] !== undefined) {
      metadata[field] = defaults[field];
      continue;
    }
    const value = mostCommon(linkMetadata.map((m) => m[field]));
    if (value !== undefined) {
      metadata[field] = value;
      inherited.push(field);
    }
  }
  for (const field of DEFAULT_ONLY_FIELDS) {
    if (defaults[field] !== undefined) metadata[field] = defaults[field];
  }

  // Option ids already used on the channel, so known values keep their ids
  metadata.properties = linkMetadata.flatMap((m) =>
    Array.isArray(m.properties) ? m.properties : [],
  );

  let tags: string[] = [];
  if (rendered) {
    if (rendered.materials) {
      metadata.materials = rendered.materials;
      const index = inherited.indexOf("materials");
      if (index !== -1) inherited.splice(index, 1);
    }
    const capped = capTags(rendered.tags, maxTags);
    tags = capped.tags;
    if (capped.warning) warnings.push(capped.warning);
  }

  return {
    draft: {
      title: product.name,
      description: rendered
        ? rendered.description
        : (product.description ?? product.name),
      tags,
      imageUrls: [
        product.imageUrl,
        product.imageUrl2,
        product.imageUrl3,
      ].filter((url): url is string => !!url),
      variants: toChannelVariants(product, variants),
      metadata,
    },
    inherited,
    section: rendered && provider ? templateSection(template, provider) : null,
    warnings,
  };
};
