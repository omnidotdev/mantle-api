import { renderProductListing } from "lib/listingTemplates/render";
import { effectiveAmount, optionsKey } from "./variants";

import type { SelectListingTemplate } from "lib/db/schema/listingTemplate.table";
import type { SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductVariant } from "lib/db/schema/productVariant.table";
import type { FieldChange } from "./reconcile";
import type { DesiredSection } from "./sections";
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
  "section",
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
 * Cap tags to a channel's limit, keeping the first ones. Returns a warning
 * naming the dropped tags when any were
 */
export const capTags = (
  tags: string[],
  maxTags: number | undefined,
): { tags: string[]; warning: string | null } => {
  if (maxTags === undefined || tags.length <= maxTags) {
    return { tags, warning: null };
  }
  const dropped = tags.slice(maxTags);
  return {
    tags: tags.slice(0, maxTags),
    warning: `${dropped.length} tag(s) over the channel's limit of ${maxTags} dropped: ${dropped.join(", ")}`,
  };
};

/**
 * Plan a Mantle to channel push for one linked product. Inventory is compared
 * per variant (matched by options) and written whole when anything differs.
 * A field outside `isSynced` keeps the channel's value. The listing title is
 * the link's channel title (`metadata.title`), falling back to the product name.
 *
 * A product with a listing template is pushed with the rendered copy: its
 * description, its tags (the product's then the template's, capped to
 * `maxTags`) and the template's materials when set; the link's stored tags
 * and materials are ignored. `section` is the shop section the template
 * names, already resolved to the channel's id. Throws when the template
 * cannot be rendered (a placeholder the product does not fill)
 */
export const planPush = ({
  product,
  variants,
  linkMetadata,
  listing,
  inventory,
  isSynced,
  force = false,
  template = null,
  maxTags,
  section,
  sectionNames,
}: {
  product: SelectProduct;
  variants: SelectProductVariant[];
  linkMetadata: Record<string, unknown>;
  listing: ChannelListing;
  inventory: ChannelInventory;
  isSynced: (field: SyncField) => boolean;
  force?: boolean;
  /** The product's listing template, when it names one */
  template?: SelectListingTemplate | null;
  /** Most tags the channel takes */
  maxTags?: number;
  section?: DesiredSection;
  /** Shop section names by id, to show the listing's current section */
  sectionNames?: ReadonlyMap<string, string>;
}): PushPlan => {
  const rendered = renderProductListing(product, template);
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

  const description = rendered ? rendered.description : product.description;
  if (
    isSynced("description") &&
    description !== null &&
    (force || description !== listing.description)
  ) {
    update.description = description;
    listingChanges.push({
      field: "description",
      from: listing.description,
      to: description,
    });
  }

  let tags = linkMetadata.tags as string[] | undefined;
  if (rendered) {
    const capped = capTags(rendered.tags, maxTags);
    tags = capped.tags;
    if (capped.warning && isSynced("tags")) warnings.push(capped.warning);
  }
  if (isSynced("tags") && tags && (force || !sameList(tags, listing.tags))) {
    update.tags = tags;
    listingChanges.push({ field: "tags", from: listing.tags, to: tags });
  }

  const materials = rendered
    ? (rendered.materials ?? undefined)
    : (linkMetadata.materials as string[] | undefined);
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

  if (section && isSynced("section")) {
    if (section.id === null) {
      warnings.push(
        section.unresolved ?? `section "${section.name}" cannot be set`,
      );
    } else if (force || section.id !== listing.sectionId) {
      update.sectionId = section.id;
      listingChanges.push({
        field: "section",
        from: listing.sectionId
          ? (sectionNames?.get(listing.sectionId) ?? listing.sectionId)
          : null,
        to: section.name,
      });
    }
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
