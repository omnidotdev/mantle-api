import { optionsKey, sameAmount, toAmount, toStoredAmount } from "./variants";

import type { SelectListingTemplate } from "lib/db/schema/listingTemplate.table";
import type { InsertProduct, SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductExternalLink } from "lib/db/schema/productExternalLink.table";
import type {
  InsertProductVariant,
  SelectProductVariant,
  VariantOptions,
} from "lib/db/schema/productVariant.table";
import type { ChannelInventory, ChannelListing } from "./types";

/** One field a plan changes */
export type FieldChange = { field: string; from: unknown; to: unknown };

/** Variant columns a reconcile writes (never `cost_price` or `supplier_sku`) */
type VariantValues = Pick<
  InsertProductVariant,
  "sku" | "price" | "quantity" | "isActive" | "position"
> & { options: VariantOptions };

type VariantPlan =
  | { kind: "create"; options: VariantOptions; values: VariantValues }
  | {
      kind: "update";
      id: string;
      options: VariantOptions;
      values: Partial<VariantValues>;
      changes: FieldChange[];
    }
  | { kind: "unchanged"; id: string; options: VariantOptions }
  /** In Mantle but not on the channel: reported, left as is */
  | { kind: "orphaned"; id: string; options: VariantOptions };

/** What reconciling one channel listing into Mantle would change */
export type ReconcilePlan = {
  externalId: string;
  title: string;
  action: "create" | "update" | "unchanged";
  productId: string | null;
  /** Every column on create; only the changed ones on update */
  product: Partial<InsertProduct>;
  productChanges: FieldChange[];
  linkMetadata: Record<string, unknown>;
  /** Link metadata keys whose value changes */
  linkChanges: string[];
  variants: VariantPlan[];
  warnings: string[];
};

/**
 * A product already linked to the listing, with its variants and its listing
 * template (null when it names none, or names one outside its workspace)
 */
export type LinkedProduct = {
  product: SelectProduct;
  link: SelectProductExternalLink;
  variants: SelectProductVariant[];
  template: SelectListingTemplate | null;
};

/** Metadata keys an earlier import wrote, now replaced (`url`, `imageUrls`) */
const LEGACY_LINK_KEYS = ["etsyUrl", "allImages"];

/** Drop undefined values so a merge never erases a stored one */
const compact = (record: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  );

/** JSON with object keys sorted, since jsonb does not keep key order */
const canonical = (value: unknown): string =>
  JSON.stringify(value ?? null, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        )
      : v,
  );

const same = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/**
 * A short product name from a channel search title: the part before the first
 * `|`, e.g. "Low-Poly Fox Sitting Desktop Figurine Statue | Gift for Animal
 * Lovers" becomes "Low-Poly Fox Sitting Desktop Figurine Statue"
 */
export const shortName = (title: string): string =>
  title.split("|")[0]!.trim() || title.trim();

/** The SKU every variant shares, else null */
const sharedSku = (skus: Array<string | null>): string | null => {
  const unique = new Set(skus);
  return unique.size === 1 ? ([...unique][0] ?? null) : null;
};

/**
 * Whether a product SKU is the design SKU its variants extend (every variant
 * SKU is it, or it plus a `-` suffix such as a color or size code)
 */
const isDesignSku = (
  productSku: string,
  skus: Array<string | null>,
): boolean =>
  skus.length > 0 &&
  skus.every(
    (variantSku) =>
      variantSku === productSku || !!variantSku?.startsWith(`${productSku}-`),
  );

const planVariants = (
  inventory: ChannelInventory,
  basePrice: number,
  existing: SelectProductVariant[],
): VariantPlan[] => {
  const byKey = new Map(existing.map((v) => [optionsKey(v.options), v]));
  const matched = new Set<string>();

  const plans: VariantPlan[] = inventory.variants.map((variant, position) => {
    const values: VariantValues = {
      sku: variant.sku,
      options: variant.options,
      // A price equal to the product's stays null, so it follows the product
      price: sameAmount(variant.price, basePrice)
        ? null
        : toStoredAmount(variant.price),
      quantity: variant.quantity,
      isActive: variant.isActive,
      position,
    };

    const current = byKey.get(optionsKey(variant.options));
    if (!current) return { kind: "create", options: variant.options, values };
    matched.add(current.id);

    const changes: FieldChange[] = [];
    const patch: Partial<VariantValues> = {};
    if ((current.sku ?? null) !== values.sku) {
      changes.push({ field: "sku", from: current.sku, to: values.sku });
      patch.sku = values.sku;
    }
    if (!sameAmount(current.price, values.price)) {
      changes.push({ field: "price", from: current.price, to: values.price });
      patch.price = values.price;
    }
    if (current.quantity !== values.quantity) {
      changes.push({
        field: "quantity",
        from: current.quantity,
        to: values.quantity,
      });
      patch.quantity = values.quantity;
    }
    if (current.isActive !== values.isActive) {
      changes.push({
        field: "isActive",
        from: current.isActive,
        to: values.isActive,
      });
      patch.isActive = values.isActive;
    }
    if (current.position !== values.position) {
      changes.push({
        field: "position",
        from: current.position,
        to: values.position,
      });
      patch.position = values.position;
    }

    return changes.length > 0
      ? {
          kind: "update",
          id: current.id,
          options: variant.options,
          values: patch,
          changes,
        }
      : { kind: "unchanged", id: current.id, options: variant.options };
  });

  for (const variant of existing) {
    if (!matched.has(variant.id)) {
      plans.push({
        kind: "orphaned",
        id: variant.id,
        options: variant.options,
      });
    }
  }

  return plans;
};

/**
 * Plan how one channel listing lands in Mantle. The channel's listing id
 * (through the product's external link) is the identity: a linked product is
 * updated, an unlinked listing becomes a new product. Variants match by
 * options. A product's name is only replaced while it still equals the
 * channel's search title, and costs are never touched
 */
export const planReconcile = ({
  organizationId,
  provider,
  listing,
  inventory,
  existing,
  skuOwners,
}: {
  organizationId: string;
  provider: string;
  listing: ChannelListing;
  inventory: ChannelInventory;
  existing: LinkedProduct | null;
  /** Product id holding each SKU in the workspace (product SKUs are unique) */
  skuOwners: Map<string, string>;
}): ReconcilePlan => {
  const warnings: string[] = [];
  const basePrice = listing.price;

  const variantSkus = inventory.variants.map((v) => v.sku);
  const existingSku = existing?.product.sku ?? null;
  // Per-color or per-size variant SKUs share no single SKU, so keep the
  // product's design SKU they all extend rather than clearing it
  let sku =
    sharedSku(variantSkus) ??
    (existingSku && isDesignSku(existingSku, variantSkus) ? existingSku : null);
  const owner = sku ? skuOwners.get(sku) : undefined;
  if (sku && owner && owner !== existing?.product.id) {
    warnings.push(`SKU ${sku} already belongs to another product; left unset`);
    sku = null;
  }

  const desired = {
    name: shortName(listing.title),
    description: listing.description,
    sku,
    unitPrice: toStoredAmount(basePrice),
    retailPrice: toStoredAmount(basePrice),
    currentQuantity: listing.quantity,
    isActive: listing.state === "active",
    imageUrl: listing.imageUrls[0] ?? null,
    imageUrl2: listing.imageUrls[1] ?? null,
    imageUrl3: listing.imageUrls[2] ?? null,
  };

  const linkMetadata = compact({
    ...Object.fromEntries(
      Object.entries(existing?.link.metadata ?? {}).filter(
        ([key]) => !LEGACY_LINK_KEYS.includes(key),
      ),
    ),
    ...compact(listing.metadata),
    ...compact(inventory.metadata),
  });
  const previousMetadata = existing?.link.metadata ?? {};
  const linkChanges = [
    ...new Set([
      ...Object.keys(linkMetadata),
      ...Object.keys(previousMetadata),
    ]),
  ].filter((key) => !same(previousMetadata[key], linkMetadata[key]));

  if (toAmount(existing?.product.costPrice) === null) {
    warnings.push("No cost price yet, so no margin");
  }

  const variants = planVariants(inventory, basePrice, existing?.variants ?? []);
  const base = {
    externalId: listing.externalId,
    title: listing.title,
    linkMetadata,
    linkChanges,
    variants,
    warnings,
  };

  if (!existing) {
    const product: Partial<InsertProduct> = {
      organizationId,
      ...desired,
      fulfillmentType: listing.isMadeToOrder ? "made_to_order" : "stocked",
      channels: [provider],
    };
    return {
      ...base,
      action: "create",
      productId: null,
      product,
      productChanges: Object.entries(product)
        .filter(([field, to]) => field !== "organizationId" && to !== null)
        .map(([field, to]) => ({ field, from: null, to })),
    };
  }

  const current = existing.product;
  const product: Partial<InsertProduct> = {};
  const productChanges: FieldChange[] = [];
  const change = <K extends keyof InsertProduct>(
    field: K,
    to: InsertProduct[K],
  ) => {
    product[field] = to;
    productChanges.push({ field, from: current[field], to });
  };

  // Keep a name someone shortened by hand; only the imported title is replaced
  if (current.name === listing.title && desired.name !== current.name) {
    change("name", desired.name);
  }
  // A templated product's listing copy is a render of Mantle data (its own
  // description is only the template's intro), so the channel's never
  // replaces it
  if (
    !current.listingTemplateId &&
    (current.description ?? null) !== desired.description
  ) {
    change("description", desired.description);
  }
  if ((current.sku ?? null) !== desired.sku) change("sku", desired.sku);
  if (!sameAmount(current.unitPrice, desired.unitPrice)) {
    change("unitPrice", desired.unitPrice);
  }
  if (!sameAmount(current.retailPrice, desired.retailPrice)) {
    change("retailPrice", desired.retailPrice);
  }
  if (current.currentQuantity !== desired.currentQuantity) {
    change("currentQuantity", desired.currentQuantity);
  }
  if (listing.isMadeToOrder && current.fulfillmentType !== "made_to_order") {
    change("fulfillmentType", "made_to_order");
  }
  if (current.isActive !== desired.isActive) {
    change("isActive", desired.isActive);
  }
  for (const field of ["imageUrl", "imageUrl2", "imageUrl3"] as const) {
    if ((current[field] ?? null) !== desired[field]) {
      change(field, desired[field]);
    }
  }
  if (!(current.channels ?? []).includes(provider)) {
    change("channels", [...(current.channels ?? []), provider]);
  }
  const hasVariantChanges = variants.some(
    (v) => v.kind === "create" || v.kind === "update",
  );
  const hasChanges =
    productChanges.length > 0 || linkChanges.length > 0 || hasVariantChanges;

  return {
    ...base,
    action: hasChanges ? "update" : "unchanged",
    productId: current.id,
    product,
    productChanges,
  };
};
