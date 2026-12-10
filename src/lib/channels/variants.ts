import type { VariantOptions } from "lib/db/schema/productVariant.table";

type Money = string | number | null | undefined;

/**
 * Stable identity of a variant's options, independent of key order, e.g.
 * `color=Black;size=Small`. Variants are matched across systems by it
 */
export const optionsKey = (options: VariantOptions): string =>
  Object.keys(options)
    .sort()
    .map((key) => `${key}=${options[key]}`)
    .join(";");

/** Human label of a variant's options, e.g. `Black / Small` */
export const optionsLabel = (options: VariantOptions): string => {
  const values = Object.values(options);
  return values.length > 0 ? values.join(" / ") : "(default)";
};

/** Parse a stored money value; null when unset or not a number */
export const toAmount = (value: Money): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const amount = typeof value === "number" ? value : Number.parseFloat(value);
  return Number.isFinite(amount) ? amount : null;
};

/** Whether two money values are the same to the cent (null equals null) */
export const sameAmount = (a: Money, b: Money): boolean => {
  const x = toAmount(a);
  const y = toAmount(b);
  if (x === null || y === null) return x === y;
  return Math.round(x * 100) === Math.round(y * 100);
};

/** A money value as stored in a numeric(12, 2) column */
export const toStoredAmount = (amount: number): string => amount.toFixed(2);

/**
 * A variant's effective price or cost: its own when set, else the product's
 * default. Null when neither is set
 */
export const effectiveAmount = (
  variantValue: Money,
  productValue: Money,
): number | null => toAmount(variantValue) ?? toAmount(productValue);
