import { optionsKey } from "../variants";

import type { VariantOptions } from "lib/db/schema/productVariant.table";
import type { ChannelVariant } from "../types";
import type {
  EtsyInventory,
  EtsyInventoryUpdate,
  EtsyOptionProperty,
  EtsyPropertyValue,
} from "./types";

/** Etsy's standard "Primary color" property */
const COLOR_PROPERTY_ID = 200;

/** Etsy's two free-form variation properties, for options with no standard one */
const CUSTOM_PROPERTY_IDS = [513, 514];

/** Etsy allows at most two variation properties per listing */
const MAX_PROPERTIES = 2;

/** Mantle option name of an Etsy property: `color` for Primary color, else its lowercased name */
const optionName = (value: EtsyPropertyValue): string =>
  value.property_id === COLOR_PROPERTY_ID
    ? "color"
    : (value.property_name ?? `property ${value.property_id}`)
        .trim()
        .toLowerCase();

const capitalize = (text: string): string =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** Map an Etsy inventory to Mantle-shaped variants, skipping deleted products */
export const fromEtsyInventory = (inventory: EtsyInventory): ChannelVariant[] =>
  inventory.products
    .filter((product) => !product.is_deleted)
    .map((product) => {
      const options: VariantOptions = {};
      for (const value of product.property_values) {
        options[optionName(value)] = value.values[0] ?? "";
      }

      const offering =
        product.offerings.find((o) => !o.is_deleted) ?? product.offerings[0];

      return {
        sku: product.sku || null,
        options,
        price: offering ? offering.price.amount / offering.price.divisor : 0,
        quantity: offering?.quantity ?? 0,
        isActive: offering?.is_enabled ?? false,
      };
    });

/** The listing's variation properties with their Etsy ids, by Mantle option name */
export const etsyPropertiesOf = (
  inventory: EtsyInventory,
): EtsyOptionProperty[] => {
  const byKey = new Map<string, EtsyOptionProperty>();

  for (const product of inventory.products) {
    if (product.is_deleted) continue;

    for (const value of product.property_values) {
      const key = optionName(value);
      const property = byKey.get(key) ?? {
        key,
        propertyId: value.property_id,
        propertyName: value.property_name ?? capitalize(key),
        scaleId: value.scale_id,
        valueIds: {},
      };
      const [name] = value.values;
      const [id] = value.value_ids;
      if (name !== undefined && id !== undefined) property.valueIds[name] = id;
      byKey.set(key, property);
    }
  }

  return [...byKey.values()];
};

/**
 * Combine property maps, the first winning per option name (and per value),
 * so ids from the live listing take precedence over stored hints
 */
export const mergeEtsyProperties = (
  ...lists: Array<EtsyOptionProperty[] | undefined>
): EtsyOptionProperty[] => {
  const byKey = new Map<string, EtsyOptionProperty>();

  for (const list of lists) {
    for (const property of list ?? []) {
      const existing = byKey.get(property.key);
      if (!existing) {
        byKey.set(property.key, {
          ...property,
          valueIds: { ...property.valueIds },
        });
        continue;
      }
      if (existing.propertyId !== property.propertyId) continue;
      existing.valueIds = { ...property.valueIds, ...existing.valueIds };
    }
  }

  return [...byKey.values()];
};

/**
 * Option names that determine `value` for every variant, Etsy's
 * `*_on_property` rule (variants that share the listed options share the
 * value). The listing's current choice is kept while the variants still fit
 * it, so a seller's "varies by" setting survives; otherwise the smallest set:
 * none when all variants agree, else one option that alone decides, else all
 */
const optionsDeciding = <T>(
  variants: ChannelVariant[],
  keys: string[],
  value: (variant: ChannelVariant) => T,
  preferred?: string[],
): string[] => {
  const decides = (subset: string[]): boolean => {
    const seen = new Map<string, string>();
    for (const variant of variants) {
      const id = subset.map((key) => variant.options[key]).join("\u0000");
      const v = JSON.stringify(value(variant));
      const prior = seen.get(id);
      if (prior !== undefined && prior !== v) return false;
      seen.set(id, v);
    }
    return true;
  };

  if (preferred?.every((key) => keys.includes(key)) && decides(preferred)) {
    return preferred;
  }
  if (decides([])) return [];
  for (const key of keys) if (decides([key])) return [key];
  return keys;
};

/**
 * Etsy accepts `*_on_property` rules on some of a listing's properties only
 * while no rule uses them all: once one does (say SKUs that differ by size and
 * color), every other rule must name no property or all of them. Widening a
 * rule is always valid, since every option together decides any value
 */
const allOrNone = <K extends string>(
  rules: Record<K, string[]>,
  keys: string[],
): Record<K, string[]> => {
  const entries = Object.entries(rules) as [K, string[]][];
  const anyAll =
    keys.length > 1 &&
    entries.some(([, names]) => names.length === keys.length);
  if (!anyAll) return rules;

  return Object.fromEntries(
    entries.map(([rule, names]) => [rule, names.length === 0 ? names : keys]),
  ) as Record<K, string[]>;
};

/** Option names across the variants, in first-seen order */
const optionNames = (variants: ChannelVariant[]): string[] => {
  const names: string[] = [];
  for (const variant of variants) {
    for (const key of Object.keys(variant.options)) {
      if (!names.includes(key)) names.push(key);
    }
  }
  return names;
};

/** Resolve each option name to an Etsy property, reusing known ids */
const resolveProperties = (
  keys: string[],
  known: EtsyOptionProperty[],
): EtsyOptionProperty[] => {
  const resolved: EtsyOptionProperty[] = [];

  for (const key of keys) {
    const match = known.find((property) => property.key === key);
    if (match) {
      resolved.push(match);
      continue;
    }

    if (key === "color") {
      resolved.push({
        key,
        propertyId: COLOR_PROPERTY_ID,
        propertyName: "Primary color",
        scaleId: null,
        valueIds: {},
      });
      continue;
    }

    const taken = new Set([
      ...resolved.map((p) => p.propertyId),
      ...known.map((p) => p.propertyId),
    ]);
    const custom = CUSTOM_PROPERTY_IDS.find((id) => !taken.has(id));
    if (custom === undefined) {
      throw new Error(`No free Etsy variation property for option "${key}"`);
    }
    resolved.push({
      key,
      propertyId: custom,
      propertyName: capitalize(key),
      scaleId: null,
      valueIds: {},
    });
  }

  return resolved;
};

/** Throw unless the variants cover every combination of option values exactly once */
const assertCompleteGrid = (variants: ChannelVariant[], keys: string[]) => {
  for (const variant of variants) {
    const missing = keys.filter((key) => !(key in variant.options));
    if (missing.length > 0) {
      throw new Error(
        `Variant ${optionsKey(variant.options) || "(default)"} is missing option ${missing.join(", ")}`,
      );
    }
  }

  const combos = new Set(variants.map((v) => optionsKey(v.options)));
  if (combos.size !== variants.length) {
    throw new Error("Two variants have the same options");
  }

  const expected = keys.reduce(
    (count, key) => count * new Set(variants.map((v) => v.options[key])).size,
    1,
  );
  if (combos.size !== expected) {
    throw new Error(
      `Etsy needs a variant for every combination of ${keys.join(" and ")} (${expected}), found ${combos.size}`,
    );
  }
};

/**
 * Build the updateListingInventory body for `variants`. Etsy property and
 * value ids come from `known` (the live listing first, then stored hints) so
 * existing variations keep their ids; a new option maps to Primary color or a
 * free-form property
 */
export const toEtsyInventoryUpdate = (
  variants: ChannelVariant[],
  known: EtsyOptionProperty[] = [],
  readinessStateId?: number,
  /** The listing's current `*_on_property` choices, kept where they still fit */
  current?: Pick<
    EtsyInventory,
    "price_on_property" | "quantity_on_property" | "sku_on_property"
  >,
): EtsyInventoryUpdate => {
  if (variants.length === 0) throw new Error("A listing needs a variant");

  // The listing's own property order first (stored options come back from
  // jsonb with their keys reordered)
  const rank = (key: string) => {
    const index = known.findIndex((property) => property.key === key);
    return index === -1 ? known.length : index;
  };
  const keys = optionNames(variants).sort((a, b) => rank(a) - rank(b));
  if (keys.length > MAX_PROPERTIES) {
    throw new Error(
      `Etsy allows ${MAX_PROPERTIES} variation options, got ${keys.join(", ")}`,
    );
  }
  assertCompleteGrid(variants, keys);

  const properties = resolveProperties(keys, known);
  const propertyIds = (names: string[]) =>
    names.map(
      (name) =>
        properties.find((property) => property.key === name)!.propertyId,
    );
  const optionNamesOf = (ids: number[] | undefined) =>
    ids?.map(
      (id) =>
        properties.find((property) => property.propertyId === id)?.key ?? "",
    );

  const rules = allOrNone(
    {
      price: optionsDeciding(
        variants,
        keys,
        (v) => Math.round(v.price * 100),
        optionNamesOf(current?.price_on_property),
      ),
      quantity: optionsDeciding(
        variants,
        keys,
        (v) => v.quantity,
        optionNamesOf(current?.quantity_on_property),
      ),
      sku: optionsDeciding(
        variants,
        keys,
        (v) => v.sku ?? "",
        optionNamesOf(current?.sku_on_property),
      ),
    },
    keys,
  );

  return {
    products: variants.map((variant) => ({
      sku: variant.sku ?? "",
      property_values: properties.map((property) => {
        const value = variant.options[property.key]!;
        const valueId = property.valueIds[value];
        return {
          property_id: property.propertyId,
          property_name: property.propertyName,
          ...(property.scaleId !== null ? { scale_id: property.scaleId } : {}),
          ...(valueId !== undefined ? { value_ids: [valueId] } : {}),
          values: [value],
        };
      }),
      offerings: [
        {
          price: variant.price,
          quantity: variant.quantity,
          is_enabled: variant.isActive,
          ...(readinessStateId !== undefined
            ? { readiness_state_id: readinessStateId }
            : {}),
        },
      ],
    })),
    price_on_property: propertyIds(rules.price),
    quantity_on_property: propertyIds(rules.quantity),
    sku_on_property: propertyIds(rules.sku),
    readiness_state_on_property: [],
  };
};

/** The readiness state (processing profile) the listing's offerings use */
export const readinessStateOf = (
  inventory: EtsyInventory,
): number | undefined => {
  for (const product of inventory.products) {
    for (const offering of product.offerings) {
      if (typeof offering.readiness_state_id === "number") {
        return offering.readiness_state_id;
      }
    }
  }
  return undefined;
};
