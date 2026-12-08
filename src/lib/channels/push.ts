import { effectiveAmount, optionsKey } from "./variants";

import type { SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductVariant } from "lib/db/schema/productVariant.table";
import type { FieldChange } from "./reconcile";
import type {
  ChannelInventory,
  ChannelListing,
  ChannelListingUpdate,
  ChannelVariant,
} from "./types";

/** Fields a push can write; a connection's `syncConfig.syncFields` narrows them */
export const SYNC_FIELDS = [
  "price",
  "quantity",
  "sku",
  "title",
  "description",
  "tags",
  "materials",
] as const;

export type SyncField = (typeof SYNC_FIELDS)[number];

/** One variant-level difference between Mantle and the channel */
type VariantChange = {
  options: ChannelVariant["options"];
  change: "add" | "remove" | "update";
  fields: FieldChange[];
};

/** What pushing one Mantle product to its channel listing would change */
export type PushPlan = {
  externalId: string;
  listingUpdate: ChannelListingUpdate | null;
  listingChanges: FieldChange[];
  /** The full inventory to write, or null when it already matches */
  inventory: ChannelVariant[] | null;
  inventoryChanges: VariantChange[];
  warnings: string[];
};

/**
 * The channel variants a Mantle product sells: one per variant, with a null
 * variant price or cost falling back to the product's. A product without
 * variants sells as a single default variant
 */
export const toChannelVariants = (
  product: SelectProduct,
  variants: SelectProductVariant[],
): ChannelVariant[] => {
  const priced = (value: number | null, label: string): number => {
    if (value === null) {
      throw new Error(`${product.name} ${label} has no price`);
    }
    return value;
  };

  if (variants.length === 0) {
    return [
      {
        sku: product.sku,
        options: {},
        price: priced(effectiveAmount(null, product.unitPrice), "(default)"),
        quantity: product.currentQuantity ?? 0,
        isActive: product.isActive ?? true,
      },
    ];
  }

  return [...variants]
    .sort((a, b) => a.position - b.position)
    .map((variant) => ({
      sku: variant.sku,
      options: variant.options,
      price: priced(
        effectiveAmount(variant.price, product.unitPrice),
        optionsKey(variant.options),
      ),
      quantity: variant.quantity,
      isActive: variant.isActive,
    }));
};

const cents = (amount: number) => Math.round(amount * 100);

const diffVariant = (
  desired: ChannelVariant,
  current: ChannelVariant,
): FieldChange[] => {
  const changes: FieldChange[] = [];
  if (cents(desired.price) !== cents(current.price)) {
    changes.push({ field: "price", from: current.price, to: desired.price });
  }
  if (desired.quantity !== current.quantity) {
    changes.push({
      field: "quantity",
      from: current.quantity,
      to: desired.quantity,
    });
  }
  if ((desired.sku ?? null) !== (current.sku ?? null)) {
    changes.push({ field: "sku", from: current.sku, to: desired.sku });
  }
  if (desired.isActive !== current.isActive) {
    changes.push({
      field: "isActive",
      from: current.isActive,
      to: desired.isActive,
    });
  }
  return changes;
};

const sameList = (a: string[] = [], b: string[] = []) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * Plan a Mantle to channel push for one linked product. Inventory is compared
 * per variant (matched by options) and written whole when anything differs.
 * A field outside `isSynced` keeps the channel's value. The listing title is
 * the link's channel title (`metadata.title`), falling back to the product name
 */
export const planPush = ({
  product,
  variants,
  linkMetadata,
  listing,
  inventory,
  isSynced,
  force = false,
}: {
  product: SelectProduct;
  variants: SelectProductVariant[];
  linkMetadata: Record<string, unknown>;
  listing: ChannelListing;
  inventory: ChannelInventory;
  isSynced: (field: SyncField) => boolean;
  force?: boolean;
}): PushPlan => {
  const currentByKey = new Map(
    inventory.variants.map((v) => [optionsKey(v.options), v]),
  );
  const warnings: string[] = [];

  // A product never reconciled has no variants yet; pushing it would replace
  // the channel's options with one default variant
  const isUnreconciled =
    variants.length === 0 &&
    inventory.variants.some((v) => Object.keys(v.options).length > 0);
  if (isUnreconciled) {
    warnings.push(
      "Mantle has no variants for this product yet; inventory skipped (import it first)",
    );
  }

  const desired = toChannelVariants(product, variants).map((variant) => {
    const current = currentByKey.get(optionsKey(variant.options));
    if (!current) return variant;
    return {
      ...variant,
      price: isSynced("price") ? variant.price : current.price,
      quantity: isSynced("quantity") ? variant.quantity : current.quantity,
      sku: isSynced("sku") ? variant.sku : current.sku,
    };
  });

  const inventoryChanges: VariantChange[] = [];
  const desiredKeys = new Set(desired.map((v) => optionsKey(v.options)));
  for (const variant of desired) {
    const current = currentByKey.get(optionsKey(variant.options));
    if (!current) {
      inventoryChanges.push({
        options: variant.options,
        change: "add",
        fields: [],
      });
      continue;
    }
    const fields = diffVariant(variant, current);
    if (fields.length > 0) {
      inventoryChanges.push({
        options: variant.options,
        change: "update",
        fields,
      });
    }
  }
  for (const current of inventory.variants) {
    if (!desiredKeys.has(optionsKey(current.options))) {
      inventoryChanges.push({
        options: current.options,
        change: "remove",
        fields: [],
      });
    }
  }

  const update: ChannelListingUpdate = { externalId: listing.externalId };
  const listingChanges: FieldChange[] = [];

  const title =
    typeof linkMetadata.title === "string" ? linkMetadata.title : product.name;
  if (isSynced("title") && (force || title !== listing.title)) {
    update.title = title;
    listingChanges.push({ field: "title", from: listing.title, to: title });
  }

  if (
    isSynced("description") &&
    product.description !== null &&
    (force || product.description !== listing.description)
  ) {
    update.description = product.description;
    listingChanges.push({
      field: "description",
      from: listing.description,
      to: product.description,
    });
  }

  const tags = linkMetadata.tags as string[] | undefined;
  if (isSynced("tags") && tags && (force || !sameList(tags, listing.tags))) {
    update.tags = tags;
    listingChanges.push({ field: "tags", from: listing.tags, to: tags });
  }

  const materials = linkMetadata.materials as string[] | undefined;
  const currentMaterials = listing.metadata.materials as string[] | undefined;
  if (
    isSynced("materials") &&
    materials &&
    (force || !sameList(materials, currentMaterials))
  ) {
    update.materials = materials;
    listingChanges.push({
      field: "materials",
      from: currentMaterials,
      to: materials,
    });
  }

  return {
    externalId: listing.externalId,
    listingUpdate: listingChanges.length > 0 ? update : null,
    listingChanges,
    inventory:
      !isUnreconciled && (force || inventoryChanges.length > 0)
        ? desired
        : null,
    inventoryChanges: isUnreconciled ? [] : inventoryChanges,
    warnings,
  };
};
