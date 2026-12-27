import { describe, expect, test } from "bun:test";

import { parseCsv, readEtsyOrders, toIsoDate } from "lib/partners/etsyCsv";

import { ETSY_CSV } from "../fixtures/etsy/ordersExport";

describe("Etsy Orders CSV", () => {
  test("reads Etsy dates", () => {
    expect(toIsoDate("11/01/26")).toBe("2026-11-01");
    expect(toIsoDate("3/7/2027")).toBe("2027-03-07");
    expect(toIsoDate("2026-11-01 10:00")).toBe("2026-11-01");
    expect(() => toIsoDate("Nov 1")).toThrow(/Unrecognized date/);
  });

  test("parses quoted fields with commas", () => {
    expect(parseCsv(ETSY_CSV)[0]?.["Coupon Details"]).toBe(
      "10% off, all items",
    );
  });

  test("parses escaped quotes, CRLF line endings and blank lines", () => {
    const rows = parseCsv('A,B\r\n"say ""hi""",2\r\n\r\n3,"x\ny"');
    expect(rows).toEqual([
      { A: 'say "hi"', B: "2" },
      { A: "3", B: "x\ny" },
    ]);
    expect(parseCsv("")).toEqual([]);
  });

  test("keeps only coded orders, uppercases codes, and bases on items after the coupon", () => {
    const orders = readEtsyOrders(parseCsv(ETSY_CSV));
    expect(orders.map((o) => o.externalOrderId)).toEqual([
      "1001",
      "1002",
      "1003",
      "1005",
    ]);
    expect(orders[1]?.code).toBe("JANE10");
    expect(orders[0]?.baseCents).toBe(2700);
    expect(orders[3]?.baseCents).toBe(950);
  });

  test("never bases below zero", () => {
    const csv =
      "Sale Date,Order ID,Coupon Code,Order Value,Discount Amount\n11/01/26,9,X,5.00,8.00\n";
    expect(readEtsyOrders(parseCsv(csv))[0]?.baseCents).toBe(0);
  });

  test("flags orders whose adjusted total differs", () => {
    const orders = readEtsyOrders(parseCsv(ETSY_CSV));
    expect(
      orders.filter((o) => o.adjusted).map((o) => o.externalOrderId),
    ).toEqual(["1003"]);
  });

  test("keeps order facts for review", () => {
    const orders = readEtsyOrders(parseCsv(ETSY_CSV));
    expect(orders[0]?.facts).toEqual({
      orderValue: 30,
      discount: 3,
      orderTotal: 34,
      adjustedTotal: null,
      shipping: 5,
      shippingDiscount: null,
      salesTax: 2,
    });
    expect(orders[2]?.facts.adjustedTotal).toBe(12);
  });

  test("a missing shipping or tax column reads as unknown, never as zero", () => {
    const [order] = readEtsyOrders(
      parseCsv(
        "Sale Date,Order ID,Coupon Code,Order Value,Shipping Discount\n11/01/26,9,X,10.00,1.50\n",
      ),
    );
    expect(order?.facts.shipping).toBeNull();
    expect(order?.facts.salesTax).toBeNull();
    expect(order?.facts.shippingDiscount).toBe(1.5);
  });

  test("reads currency and buyer id, defaulting currency to USD", () => {
    const [first] = readEtsyOrders(parseCsv(ETSY_CSV));
    expect(first?.currency).toBe("USD");
    expect(first?.buyerUserId).toBe("b1");
    const noCurrency =
      "Sale Date,Order ID,Coupon Code,Order Value\n11/01/26,9,X,10.00\n";
    const [order] = readEtsyOrders(parseCsv(noCurrency));
    expect(order?.currency).toBe("USD");
    expect(order?.buyerUserId).toBeNull();
  });

  test("a wrong export type is rejected clearly", () => {
    expect(() =>
      readEtsyOrders(parseCsv("Sale Date,Item Name\n11/01/26,Thing\n")),
    ).toThrow(/Orders, not Order Items/);
  });
});
