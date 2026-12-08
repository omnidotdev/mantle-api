import { toChannelVariants } from "./push";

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
 * A channel draft for a Mantle product with no listing yet. Returns the draft
 * and which fields were inherited from other listings rather than set in the
 * connection's defaults
 */
export const buildDraft = ({
  product,
  variants,
  listingDefaults = {},
  linkMetadata,
}: {
  product: SelectProduct;
  variants: SelectProductVariant[];
  listingDefaults?: Record<string, unknown>;
  /** Metadata of the workspace's existing links on this channel */
  linkMetadata: Array<Record<string, unknown>>;
}): { draft: ChannelListingDraft; inherited: string[] } => {
  const metadata: Record<string, unknown> = {};
  const inherited: string[] = [];

  for (const field of INHERITED_FIELDS) {
    if (listingDefaults[field] !== undefined) {
      metadata[field] = listingDefaults[field];
      continue;
    }
    const value = mostCommon(linkMetadata.map((m) => m[field]));
    if (value !== undefined) {
      metadata[field] = value;
      inherited.push(field);
    }
  }

  // Option ids already used on the channel, so known values keep their ids
  metadata.properties = linkMetadata.flatMap((m) =>
    Array.isArray(m.properties) ? m.properties : [],
  );

  return {
    draft: {
      title: product.name,
      description: product.description ?? product.name,
      tags: [],
      imageUrls: [
        product.imageUrl,
        product.imageUrl2,
        product.imageUrl3,
      ].filter((url): url is string => !!url),
      variants: toChannelVariants(product, variants),
      metadata,
    },
    inherited,
  };
};
