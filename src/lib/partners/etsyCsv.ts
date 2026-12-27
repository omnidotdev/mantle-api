/**
 * Reader for Etsy's "Orders" CSV export, the only place Etsy exposes the coupon
 * code a buyer used. Ported from MatterForge's spreadsheet program (phase 0).
 * Buyer names and addresses are never read
 */

/** One coded order from Etsy's Orders export */
export interface EtsyOrder {
  externalOrderId: string;
  /** YYYY-MM-DD */
  saleDate: string;
  /** Coupon code, uppercased */
  code: string;
  /** Item total after the coupon, excluding shipping and tax, in cents */
  baseCents: number;
  /** Whether Etsy's adjusted total differs from the order total (refund or edit) */
  adjusted: boolean;
  currency: string;
  buyerUserId: string | null;
  /** Order facts kept on the conversion for review (no personal data) */
  facts: EtsyOrderFacts;
}

/**
 * Dollar amounts as Etsy reports them. Shipping, shipping discount and sales
 * tax are null when the export has no such column, so a missing column is
 * never read as zero
 */
interface EtsyOrderFacts {
  orderValue: number;
  discount: number;
  orderTotal: number;
  adjustedTotal: number | null;
  shipping: number | null;
  shippingDiscount: number | null;
  salesTax: number | null;
}

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, newlines in quotes) */
export const parseCsv = (text: string): Record<string, string>[] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }

  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }

  const [header, ...body] = rows.filter((r) => r.some((v) => v.trim() !== ""));

  if (!header) return [];

  return body.map((r) =>
    Object.fromEntries(header.map((h, i) => [h.trim(), (r[i] ?? "").trim()])),
  );
};

const money = (value: string | undefined) =>
  Number((value ?? "").replace(/[^0-9.-]/g, "")) || 0;

const toCents = (dollars: number) => Math.round(dollars * 100);

/** An amount from a column the export may not have, null when it has none */
const optionalMoney = (row: Record<string, string>, column: string) =>
  column in row ? money(row[column]) : null;

/** Etsy writes dates as MM/DD/YY or MM/DD/YYYY */
export const toIsoDate = (value: string): string => {
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(value);

  if (iso) return iso[0];

  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(value);

  if (!m) throw new Error(`Unrecognized date "${value}"`);

  const [, mm, dd, yy] = m;
  const year = yy && yy.length === 2 ? `20${yy}` : yy;

  return `${year}-${mm?.padStart(2, "0")}-${dd?.padStart(2, "0")}`;
};

const REQUIRED = ["Sale Date", "Order ID", "Coupon Code", "Order Value"];

/** Turn Etsy order rows into the orders that carry a coupon code */
export const readEtsyOrders = (rows: Record<string, string>[]): EtsyOrder[] => {
  const first = rows[0];

  if (first) {
    const missing = REQUIRED.filter((col) => !(col in first));

    if (missing.length)
      throw new Error(
        `Not an Etsy Orders export: missing ${missing.join(", ")}. Download Orders, not Order Items`,
      );
  }

  return rows
    .filter((r) => r["Coupon Code"])
    .map((r) => {
      const orderValue = money(r["Order Value"]);
      const discount = money(r["Discount Amount"]);
      const orderTotal = money(r["Order Total"]);
      const adjustedTotal = r["Adjusted Order Total"]
        ? money(r["Adjusted Order Total"])
        : null;

      return {
        externalOrderId: r["Order ID"] ?? "",
        saleDate: toIsoDate(r["Sale Date"] ?? ""),
        code: (r["Coupon Code"] ?? "").toUpperCase(),
        baseCents: Math.max(0, toCents(orderValue) - toCents(discount)),
        adjusted:
          adjustedTotal !== null &&
          Math.abs(adjustedTotal - orderTotal) > 0.005,
        currency: (r.Currency || "USD").toUpperCase(),
        buyerUserId: r["Buyer User ID"] || null,
        facts: {
          orderValue,
          discount,
          orderTotal,
          adjustedTotal,
          shipping: optionalMoney(r, "Shipping"),
          shippingDiscount: optionalMoney(r, "Shipping Discount"),
          salesTax: optionalMoney(r, "Sales Tax"),
        },
      };
    });
};
