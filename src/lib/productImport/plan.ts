/**
 * @file Plan `bun import:products`: compare a manifest with a workspace's
 * products (matched by SKU) and their variants (matched by options) and work
 * out what to create and change.
 *
 * Only what the manifest sets is compared, so a field edited in the app and
 * left out of the manifest stays. Nothing is ever deleted: a variant the
 * manifest does not list is reported and left as it is.
 *
 * Pure: reading the manifest and the database is the script's job.
 */

import {
  effectiveAmount,
  optionsKey,
  optionsLabel,
  sameAmount,
} from "lib/channels/variants";
import {
  ListingTemplateError,
  renderListing,
} from "lib/listingTemplates/render";

import type { FieldChange } from "lib/channels/reconcile";
import type { SelectListingTemplate } from "lib/db/schema/listingTemplate.table";
import type { InsertProduct, SelectProduct } from "lib/db/schema/product.table";
import type {
  InsertProductVariant,
  SelectProductVariant,
  VariantOptions,
} from "lib/db/schema/productVariant.table";
import type {
  ManifestProduct,
  ManifestProductFields,
  ManifestVariantFields,
} from "./manifest";

export type PlannerTemplate = Pick<
  SelectListingTemplate,
  | "id"
  | "organizationId"
  | "name"
  | "description"
  | "tags"
  | "materials"
  | "channelDefaults"
>;

/** A product already in the workspace, with its variants */
export interface ExistingProduct {
  product: Pick<
    SelectProduct,
    | "id"
    | "organizationId"
    | "sku"
    | "listingTemplateId"
    | keyof ManifestProductFields
  >;
  variants: Array<
    Pick<
      SelectProductVariant,
      | "id"
      | "sku"
      | "options"
      | "price"
      | "costPrice"
      | "supplierSku"
      | "quantity"
      | "isActive"
      | "position"
    >
  >;
}

type VariantValues = Pick<InsertProductVariant, "options" | "position"> &
  ManifestVariantFields;

type VariantImportPlan =
  | { kind: "create"; options: VariantOptions; values: VariantValues }
  | {
      kind: "update";
      id: string;
      options: VariantOptions;
      values: Partial<VariantValues>;
      changes: FieldChange[];
    }
  | { kind: "unchanged"; id: string; options: VariantOptions };

export interface ProductImportPlan {
  sku: string;
  name: string;
  action: "create" | "update" | "unchanged";
  /** The existing product's id, null for a new one */
  productId: string | null;
  /** A new product's values, or an existing one's changed columns */
  values: Partial<InsertProduct>;
  /** Name of the listing template the product ends up with */
  listingTemplate: string | null;
  /** Changed product fields (`listingTemplate` by name) */
  changes: FieldChange[];
  variants: VariantImportPlan[];
  /** Labels of existing variants the manifest does not list (left as they are) */
  untouchedVariants: string[];
  /** Worth a look, but not blocking */
  warnings: string[];
  /** Blocking: a run with any is not applied */
  errors: string[];
}

const AMOUNT_FIELDS = new Set([
  "unitPrice",
  "costPrice",
  "retailPrice",
  "weight",
  "price",
]);

/** Whether a stored value already equals the manifest's */
const sameValue = (field: string, current: unknown, next: unknown): boolean =>
  AMOUNT_FIELDS.has(field)
    ? sameAmount(current as string | null, next as string | null)
    : Bun.deepEquals(current ?? null, next ?? null);

/** The changes setting `fields` on `current` makes */
const diffFields = (
  current: Record<string, unknown>,
  fields: Record<string, unknown>,
): { values: Record<string, unknown>; changes: FieldChange[] } => {
  const values: Record<string, unknown> = {};
  const changes: FieldChange[] = [];
  for (const [field, next] of Object.entries(fields)) {
    if (sameValue(field, current[field], next)) continue;
    values[field] = next;
    changes.push({ field, from: current[field] ?? null, to: next });
  }
  return { values, changes };
};

const VARIANT_FIELD_ORDER: Array<keyof ManifestVariantFields> = [
  "sku",
  "price",
  "costPrice",
  "supplierSku",
  "quantity",
  "isActive",
];

const planVariants = (
  manifest: ManifestProduct,
  current: ExistingProduct | undefined,
): { variants: VariantImportPlan[]; untouched: string[] } => {
  const byOptions = new Map(
    (current?.variants ?? []).map((variant) => [
      optionsKey(variant.options),
      variant,
    ]),
  );
  const matched = new Set<string>();

  const variants = manifest.variants.map((variant): VariantImportPlan => {
    const key = optionsKey(variant.options);
    const row = byOptions.get(key);

    if (!row) {
      return {
        kind: "create",
        options: variant.options,
        values: {
          ...variant.fields,
          sku: variant.fields.sku ?? manifest.sku,
          options: variant.options,
          quantity: variant.fields.quantity ?? 0,
          position: variant.position,
        },
      };
    }

    matched.add(key);
    const ordered: Record<string, unknown> = {};
    for (const field of VARIANT_FIELD_ORDER) {
      if (variant.fields[field] !== undefined)
        ordered[field] = variant.fields[field];
    }
    ordered.position = variant.position;

    const { values, changes } = diffFields(row, ordered);
    return changes.length > 0
      ? {
          kind: "update",
          id: row.id,
          options: variant.options,
          values,
          changes,
        }
      : { kind: "unchanged", id: row.id, options: variant.options };
  });

  const untouched =
    manifest.variants.length > 0
      ? (current?.variants ?? [])
          .filter((variant) => !matched.has(optionsKey(variant.options)))
          .map((variant) => optionsLabel(variant.options))
      : [];

  return { variants, untouched };
};

/**
 * Warnings for a product a channel would list: a variant (or the product,
 * without variants) with nothing to sell or no price
 */
/** Etsy refuses longer SKUs */
const ETSY_SKU_LIMIT = 32;

const channelWarnings = (
  product: Pick<
    SelectProduct,
    "channels" | "isActive" | "unitPrice" | "currentQuantity"
  >,
  variants: Array<{
    label: string;
    price: unknown;
    quantity: number;
    sku: string | null;
  }>,
  productSku: string,
): string[] => {
  if (!product.isActive || (product.channels ?? []).length === 0) return [];

  const sellable =
    variants.length > 0
      ? variants
      : [
          {
            label: "product",
            price: null,
            quantity: product.currentQuantity ?? 0,
            sku: productSku,
          },
        ];

  const warnings: string[] = [];
  const onEtsy = (product.channels ?? []).includes("etsy");
  for (const { label, price, quantity, sku } of sellable) {
    if (onEtsy && sku && sku.length > ETSY_SKU_LIMIT) {
      warnings.push(
        `${label}: SKU ${sku} is over Etsy's ${ETSY_SKU_LIMIT} characters`,
      );
    }
    if (quantity === 0)
      warnings.push(`${label}: quantity 0, so channels cannot sell it`);
    if (effectiveAmount(price as string | null, product.unitPrice) === null) {
      warnings.push(
        `${label}: no price (set unitPrice or the variant's price)`,
      );
    }
  }
  return warnings;
};

const planProduct = (
  organizationId: string,
  manifest: ManifestProduct,
  current: ExistingProduct | undefined,
  templates: PlannerTemplate[],
): ProductImportPlan => {
  const errors: string[] = [];
  const own = templates.filter(
    (template) => template.organizationId === organizationId,
  );

  // The template the product ends up with
  let templateId = current?.product.listingTemplateId ?? null;
  const templateChanges: FieldChange[] = [];
  if (manifest.listingTemplate !== undefined) {
    const named =
      manifest.listingTemplate === null
        ? null
        : (own.find((template) => template.name === manifest.listingTemplate) ??
          undefined);

    if (named === undefined) {
      errors.push(
        `No listing template named "${manifest.listingTemplate}" in this workspace`,
      );
    } else if ((named?.id ?? null) !== templateId) {
      const from = own.find((template) => template.id === templateId);
      templateChanges.push({
        field: "listingTemplate",
        from: from?.name ?? templateId,
        to: named?.name ?? null,
      });
      templateId = named?.id ?? null;
    }
  }

  const { values, changes } = current
    ? diffFields(current.product, manifest.fields)
    : {
        values: { ...manifest.fields } as Record<string, unknown>,
        changes: [],
      };
  if (current && templateChanges.length > 0) {
    values.listingTemplateId = templateId;
    changes.push(...templateChanges);
  }

  // The product as it will be, to check its template and channel readiness
  const merged = {
    description: null,
    templateFields: {},
    tags: [],
    channels: [],
    isActive: true,
    unitPrice: null,
    currentQuantity: 0,
    ...current?.product,
    ...manifest.fields,
  };

  const template = own.find((candidate) => candidate.id === templateId);
  if (template) {
    try {
      renderListing({ product: merged, template });
    } catch (error) {
      if (error instanceof ListingTemplateError) errors.push(error.message);
      else throw error;
    }
  }

  const { variants, untouched } = planVariants(manifest, current);

  const finalVariants = [
    ...variants.map((plan) => {
      const row =
        plan.kind === "create"
          ? undefined
          : current?.variants.find((variant) => variant.id === plan.id);
      const manifestVariant = manifest.variants.find(
        (variant) => optionsKey(variant.options) === optionsKey(plan.options),
      );
      return {
        label: optionsLabel(plan.options),
        price:
          manifestVariant?.fields.price !== undefined
            ? manifestVariant.fields.price
            : (row?.price ?? null),
        quantity: manifestVariant?.fields.quantity ?? row?.quantity ?? 0,
        sku: manifestVariant?.fields.sku ?? row?.sku ?? manifest.sku,
      };
    }),
    ...(current?.variants ?? [])
      .filter(
        (row) =>
          !manifest.variants.some(
            (variant) =>
              optionsKey(variant.options) === optionsKey(row.options),
          ),
      )
      .map((row) => ({
        label: optionsLabel(row.options),
        price: row.price,
        quantity: row.quantity,
        sku: row.sku,
      })),
  ];

  const action = !current
    ? "create"
    : changes.length > 0 ||
        variants.some((variant) => variant.kind !== "unchanged")
      ? "update"
      : "unchanged";

  return {
    sku: manifest.sku,
    name: manifest.fields.name,
    action,
    productId: current?.product.id ?? null,
    values: current
      ? values
      : {
          ...values,
          sku: manifest.sku,
          ...(templateId && { listingTemplateId: templateId }),
        },
    changes,
    variants,
    listingTemplate: template?.name ?? null,
    untouchedVariants: untouched,
    warnings: channelWarnings(merged, finalVariants, manifest.sku),
    errors,
  };
};

/** Plan every product in a manifest against the workspace's catalog */
export const planProductImport = ({
  organizationId,
  manifest,
  existing,
  templates,
}: {
  organizationId: string;
  manifest: ManifestProduct[];
  /** The workspace's products by SKU */
  existing: Map<string, ExistingProduct>;
  /** The workspace's listing templates (others are ignored) */
  templates: PlannerTemplate[];
}): ProductImportPlan[] =>
  manifest.map((product) =>
    planProduct(organizationId, product, existing.get(product.sku), templates),
  );
