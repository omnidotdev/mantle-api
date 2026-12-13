/**
 * @file Read a product manifest for `bun import:products`: a JSON file of
 * products and their variants, the catalog as code.
 *
 * ```json
 * {
 *   "defaults": { "fulfillmentType": "made_to_order", "channels": ["etsy"] },
 *   "products": [
 *     {
 *       "sku": "3DP-KEY-ZOD-LEO",
 *       "name": "Leo Keychain",
 *       "unitPrice": 14,
 *       "listingTemplate": "Zodiac Keychains",
 *       "templateFields": { "sign": "Leo" },
 *       "variants": [{ "options": { "color": "Black" }, "quantity": 10 }]
 *     }
 *   ]
 * }
 * ```
 *
 * Keys are the product and variant column names, except `listingTemplate`
 * (a template's name in the workspace). `defaults` is merged into every
 * product, its own keys winning. A key left out is left as it is on an
 * existing product.
 *
 * A variant without its own `sku` gets one from `skuCodes`, a code per option
 * value (`{ "size": { "Small": "S" }, "color": { "Black": "BLK" } }`): the
 * product's SKU plus the code of each option it has, in `skuCodes` order
 * (`3DP-FIG-FOX-S-BLK`). Without a code for it, a variant uses the product's
 * SKU.
 *
 * Pure: reading the file is the script's job.
 */

import { optionsKey, toStoredAmount } from "lib/channels/variants";

import type { InsertProduct } from "lib/db/schema/product.table";
import type {
  InsertProductVariant,
  VariantOptions,
} from "lib/db/schema/productVariant.table";

/** Product columns a manifest sets */
export type ManifestProductFields = Pick<
  InsertProduct,
  | "name"
  | "description"
  | "unitPrice"
  | "costPrice"
  | "retailPrice"
  | "weight"
  | "category1"
  | "category2"
  | "fulfillmentType"
  | "channels"
  | "templateFields"
  | "tags"
  | "isActive"
  | "currentQuantity"
  | "supplierSku"
  | "upc"
>;

/** Variant columns a manifest sets */
export type ManifestVariantFields = Partial<
  Pick<
    InsertProductVariant,
    "sku" | "price" | "costPrice" | "supplierSku" | "quantity" | "isActive"
  >
>;

interface ManifestVariant {
  options: VariantOptions;
  /** Only the fields the manifest gives; `sku` unset means the product's */
  fields: ManifestVariantFields;
  /** Order in the manifest, stored as the variant's position */
  position: number;
}

export interface ManifestProduct {
  sku: string;
  /** Only the fields the manifest gives (always `name`) */
  fields: Partial<ManifestProductFields> & { name: string };
  /** Name of a listing template, null to clear it, undefined to leave it */
  listingTemplate?: string | null;
  variants: ManifestVariant[];
}

/** A manifest that cannot be imported, with every problem found */
export class ManifestError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(
      `The manifest has ${problems.length} problem(s):\n${problems.map((problem) => `  ${problem}`).join("\n")}`,
    );
    this.name = "ManifestError";
    this.problems = problems;
  }
}

const FULFILLMENT_TYPES = ["stocked", "dropship", "made_to_order"];

type Kind =
  | "text"
  | "nullableText"
  | "amount"
  | "count"
  | "boolean"
  | "strings"
  | "stringMap";

const PRODUCT_KEYS: Record<keyof ManifestProductFields, Kind> = {
  name: "text",
  description: "nullableText",
  unitPrice: "amount",
  costPrice: "amount",
  retailPrice: "amount",
  weight: "amount",
  category1: "nullableText",
  category2: "nullableText",
  fulfillmentType: "text",
  channels: "strings",
  templateFields: "stringMap",
  tags: "strings",
  isActive: "boolean",
  currentQuantity: "count",
  supplierSku: "nullableText",
  upc: "nullableText",
};

const VARIANT_KEYS: Record<keyof ManifestVariantFields, Kind> = {
  sku: "text",
  price: "amount",
  costPrice: "amount",
  supplierSku: "nullableText",
  quantity: "count",
  isActive: "boolean",
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringMap = (value: unknown): value is Record<string, string> =>
  isObject(value) &&
  Object.values(value).every((item) => typeof item === "string");

/**
 * Check one value against its kind, returning the value to store or a
 * problem. Amounts are stored as numeric(…, 2) strings, so `14` and `"14.0"`
 * both become `"14.00"`
 */
const readValue = (
  kind: Kind,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; problem: string } => {
  switch (kind) {
    case "text":
      return typeof value === "string" && value.trim().length > 0
        ? { ok: true, value: value.trim() }
        : { ok: false, problem: "must be a non-empty string" };
    case "nullableText":
      return value === null || typeof value === "string"
        ? { ok: true, value }
        : { ok: false, problem: "must be a string or null" };
    case "amount": {
      if (value === null) return { ok: true, value: null };
      const amount =
        typeof value === "number"
          ? value
          : typeof value === "string" && value.trim() !== ""
            ? Number(value)
            : Number.NaN;
      return Number.isFinite(amount) && amount >= 0
        ? { ok: true, value: toStoredAmount(amount) }
        : { ok: false, problem: "must be an amount of 0 or more" };
    }
    case "count":
      return Number.isInteger(value) && (value as number) >= 0
        ? { ok: true, value }
        : { ok: false, problem: "must be a whole number of 0 or more" };
    case "boolean":
      return typeof value === "boolean"
        ? { ok: true, value }
        : { ok: false, problem: "must be true or false" };
    case "strings":
      return Array.isArray(value) &&
        value.every((item) => typeof item === "string")
        ? { ok: true, value }
        : { ok: false, problem: "must be a list of strings" };
    case "stringMap":
      return isStringMap(value)
        ? { ok: true, value }
        : { ok: false, problem: "must be an object of strings" };
  }
};

/** Read the keys of `source` listed in `kinds` into `target` */
const readFields = (
  source: Record<string, unknown>,
  kinds: Record<string, Kind>,
  skip: Set<string>,
  target: Record<string, unknown>,
  where: string,
  problems: string[],
) => {
  for (const [key, value] of Object.entries(source)) {
    if (skip.has(key)) continue;
    const kind = kinds[key];
    if (!kind) {
      problems.push(`${where}: unknown key "${key}"`);
      continue;
    }
    const read = readValue(kind, value);
    if (read.ok) target[key] = read.value;
    else problems.push(`${where}.${key}: ${read.problem}`);
  }
};

/** Option value codes by option name, in SKU order */
type SkuCodes = Record<string, Record<string, string>>;

const readSkuCodes = (raw: unknown, problems: string[]): SkuCodes => {
  if (raw === undefined) return {};
  if (!isObject(raw)) {
    problems.push("skuCodes: must be an object of options");
    return {};
  }
  const codes: SkuCodes = {};
  for (const [option, values] of Object.entries(raw)) {
    if (
      isStringMap(values) &&
      Object.values(values).every((code) => /^[A-Za-z0-9]+$/.test(code))
    ) {
      codes[option] = values;
    } else {
      problems.push(
        `skuCodes.${option}: must be an object of codes by option value (letters and digits)`,
      );
    }
  }
  return codes;
};

/** A variant's SKU from its options' codes, or undefined when none has one */
const skuFromCodes = (
  productSku: string,
  options: VariantOptions,
  skuCodes: SkuCodes,
  at: string,
  problems: string[],
): string | undefined => {
  const codes: string[] = [];
  for (const [option, values] of Object.entries(skuCodes)) {
    const value = options[option];
    if (value === undefined) continue;
    const code = values[value];
    if (code === undefined) {
      problems.push(`${at}: no SKU code for ${option} "${value}" in skuCodes`);
      continue;
    }
    codes.push(code);
  }
  return codes.length > 0 ? [productSku, ...codes].join("-") : undefined;
};

const readVariants = (
  raw: unknown,
  productSku: string,
  skuCodes: SkuCodes,
  where: string,
  problems: string[],
): ManifestVariant[] => {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}.variants: must be a list`);
    return [];
  }

  const variants: ManifestVariant[] = [];
  const seen = new Map<string, number>();

  raw.forEach((entry, position) => {
    const at = `${where}.variants[${position}]`;
    if (!isObject(entry)) {
      problems.push(`${at}: must be an object`);
      return;
    }

    const options = entry.options ?? {};
    if (!isStringMap(options)) {
      problems.push(`${at}.options: must be an object of strings`);
      return;
    }
    if (raw.length > 1 && Object.keys(options).length === 0) {
      problems.push(
        `${at}: options are required when a product has several variants`,
      );
    }

    const identity = optionsKey(options);
    const twin = seen.get(identity);
    if (twin !== undefined)
      problems.push(`${at}: options repeat variants[${twin}]`);
    else seen.set(identity, position);

    const fields: Record<string, unknown> = {};
    readFields(entry, VARIANT_KEYS, new Set(["options"]), fields, at, problems);
    if (fields.sku === undefined) {
      const sku = skuFromCodes(productSku, options, skuCodes, at, problems);
      if (sku !== undefined) fields.sku = sku;
    }
    variants.push({
      options,
      fields: fields as ManifestVariantFields,
      position,
    });
  });

  return variants;
};

/** Parse and check a manifest, throwing a ManifestError naming every problem */
export const parseProductManifest = (raw: unknown): ManifestProduct[] => {
  const problems: string[] = [];

  if (!isObject(raw))
    throw new ManifestError(["The manifest must be a JSON object"]);
  for (const key of Object.keys(raw)) {
    if (!["defaults", "products", "skuCodes"].includes(key))
      problems.push(`unknown key "${key}"`);
  }

  const skuCodes = readSkuCodes(raw.skuCodes, problems);

  const defaults = raw.defaults ?? {};
  if (!isObject(defaults)) problems.push("defaults: must be an object");
  if (!Array.isArray(raw.products)) {
    throw new ManifestError([...problems, "products: must be a list"]);
  }

  const products: ManifestProduct[] = [];
  const skus = new Set<string>();

  raw.products.forEach((entry: unknown, index: number) => {
    const where = `products[${index}]`;
    if (!isObject(entry)) {
      problems.push(`${where}: must be an object`);
      return;
    }

    const merged: Record<string, unknown> = {
      ...(isObject(defaults) ? defaults : {}),
      ...entry,
    };

    const sku = merged.sku;
    if (typeof sku !== "string" || sku.trim().length === 0) {
      problems.push(`${where}: sku is required`);
      return;
    }
    if (skus.has(sku.trim())) {
      problems.push(`${where}: SKU "${sku.trim()}" is listed twice`);
      return;
    }
    skus.add(sku.trim());

    if (merged.name === undefined) problems.push(`${where}: name is required`);

    const fields: Record<string, unknown> = {};
    readFields(
      merged,
      PRODUCT_KEYS,
      new Set(["sku", "listingTemplate", "variants"]),
      fields,
      where,
      problems,
    );

    if (
      typeof fields.fulfillmentType === "string" &&
      !FULFILLMENT_TYPES.includes(fields.fulfillmentType)
    ) {
      problems.push(
        `${where}.fulfillmentType: must be one of ${FULFILLMENT_TYPES.join(", ")}`,
      );
    }

    const listingTemplate = merged.listingTemplate;
    if (
      listingTemplate !== undefined &&
      listingTemplate !== null &&
      (typeof listingTemplate !== "string" ||
        listingTemplate.trim().length === 0)
    ) {
      problems.push(
        `${where}.listingTemplate: must be a template name or null`,
      );
    }

    products.push({
      sku: sku.trim(),
      fields: fields as ManifestProduct["fields"],
      ...(listingTemplate !== undefined && {
        listingTemplate:
          typeof listingTemplate === "string" ? listingTemplate.trim() : null,
      }),
      variants: readVariants(
        merged.variants,
        sku.trim(),
        skuCodes,
        where,
        problems,
      ),
    });
  });

  if (problems.length > 0) throw new ManifestError(problems);
  return products;
};
