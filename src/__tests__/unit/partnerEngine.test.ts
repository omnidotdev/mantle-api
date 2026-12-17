import { describe, expect, test } from "bun:test";

import {
  buildStatement,
  commissionCents,
  isDue,
  rateConversions,
  rateFor,
} from "lib/partners/engine";
import { parseCsv, readEtsyOrders } from "lib/partners/etsyCsv";

import { ETSY_CSV } from "../fixtures/etsy/ordersExport";

import type { EngineConversion, Level, Settings } from "lib/partners/engine";

const levels: Level[] = [
  { from: 0, rate: 0.1 },
  { from: 500, rate: 0.15 },
  { from: 2000, rate: 0.2 },
];
const settings: Settings = { holdDays: 30, minimumPayoutCents: 2500, levels };

/** Phase 0 semantics: Etsy rows -> conversions for one partner code */
const fromCsv = (code: string, since: string): EngineConversion[] =>
  readEtsyOrders(parseCsv(ETSY_CSV))
    .filter((o) => o.code === code.toUpperCase() && o.saleDate >= since)
    .map((o) => ({
      id: o.externalOrderId,
      externalOrderId: o.externalOrderId,
      occurredOn: o.saleDate,
      baseCents: o.baseCents,
      counted: !o.adjusted,
    }));

const order = (
  id: string,
  occurredOn: string,
  base: number,
  counted = true,
): EngineConversion => ({
  id,
  externalOrderId: id,
  occurredOn,
  baseCents: base * 100,
  counted,
});

describe("partner commission engine", () => {
  const jane = { fixedRate: 0.1 };

  test("commission is on the item total after the coupon, not shipping or tax", () => {
    const s = buildStatement(
      fromCsv("jane10", "2026-11-01"),
      jane,
      [],
      settings,
      "2026-12-07",
    );
    expect(s.eligible.map((e) => e.commissionCents)).toEqual([270]);
    expect(s.earnedCents).toBe(270);
  });

  test("orders still in the hold period are not owed yet", () => {
    const s = buildStatement(
      fromCsv("jane10", "2026-11-01"),
      jane,
      [],
      settings,
      "2026-12-07",
    );
    expect(s.pending.map((p) => p.id)).toEqual(["1002"]);
  });

  test("refunded or adjusted orders go to review", () => {
    const s = buildStatement(
      fromCsv("jane10", "2026-11-01"),
      jane,
      [],
      settings,
      "2026-12-07",
    );
    expect(s.review.map((c) => c.id)).toEqual(["1003"]);
  });

  test("payouts are subtracted and small balances carry over", () => {
    const s = buildStatement(
      fromCsv("jane10", "2026-11-01"),
      jane,
      [100],
      settings,
      "2027-01-15",
    );
    expect(s.earnedCents).toBe(720);
    expect(s.paidCents).toBe(100);
    expect(s.owedCents).toBe(620);
    expect(s.payNow).toBe(false);
  });

  test("a balance at the minimum is paid now", () => {
    const s = buildStatement(
      [order("a", "2026-11-01", 250)],
      jane,
      [],
      settings,
      "2027-01-15",
    );
    expect(s.owedCents).toBe(2500);
    expect(s.payNow).toBe(true);
  });

  test("an order seen twice counts once", () => {
    const once = fromCsv("jane10", "2026-11-01");
    const s = buildStatement([...once, ...once], jane, [], settings, "2026-12-07");
    expect(s.eligible).toHaveLength(1);
  });

  test("levels start at 10% and step up at $500 and $2,000 of sales", () => {
    expect(rateFor(0, levels)).toBe(0.1);
    expect(rateFor(49_999, levels)).toBe(0.1);
    expect(rateFor(50_000, levels)).toBe(0.15);
    expect(rateFor(250_000, levels)).toBe(0.2);
  });

  test("levels must start at 0", () => {
    expect(() => rateFor(0, [{ from: 100, rate: 0.1 }])).toThrow(/start at 0/);
  });

  test("a level-up applies from the next order, and pending orders show their rate", () => {
    const sam = [
      order("a", "2026-11-01", 480),
      order("b", "2026-11-02", 40),
      order("c", "2026-11-03", 100),
      order("d", "2026-12-20", 10),
    ];
    const s = buildStatement(sam, {}, [], settings, "2027-01-05");
    expect(s.eligible.map((e) => [e.id, e.rate, e.commissionCents])).toEqual([
      ["a", 0.1, 4800],
      ["b", 0.1, 400],
      ["c", 0.15, 1500],
    ]);
    expect(s.pending.map((p) => p.rate)).toEqual([0.15]);
    expect(s.lifetimeSalesCents).toBe(63_000);
    expect(s.levelSalesCents).toBe(62_000);
    expect(s.currentRate).toBe(0.15);
  });

  test("only approved sales move a partner up a level", () => {
    // $600 of sales still in hold: the next order stays at the first level
    const s = buildStatement(
      [order("a", "2026-12-01", 600), order("b", "2026-12-02", 50)],
      {},
      [],
      settings,
      "2026-12-10",
    );
    expect(s.pending.map((p) => [p.id, p.rate])).toEqual([
      ["a", 0.1],
      ["b", 0.1],
    ]);
    expect(s.lifetimeSalesCents).toBe(65_000);
    expect(s.levelSalesCents).toBe(0);
    expect(s.currentRate).toBe(0.1);
  });

  test("refunded orders that never cleared their hold do not count toward a level", () => {
    const s = buildStatement(
      [order("a", "2026-11-01", 600, false), order("b", "2026-11-02", 50)],
      {},
      [],
      settings,
      "2027-01-05",
    );
    expect(s.eligible.map((e) => e.rate)).toEqual([0.1]);
    expect(s.levelSalesCents).toBe(5000);
  });

  test("a level reached by an approved sale is kept after that sale is refunded", () => {
    // The $600 sale was approved, then reversed: its high-water mark stays
    const s = buildStatement(
      [order("a", "2026-11-01", 600, false), order("b", "2026-11-02", 50)],
      { floorSalesCents: 60_000 },
      [],
      settings,
      "2027-01-05",
    );
    expect(s.eligible.map((e) => [e.id, e.rate])).toEqual([["b", 0.15]]);
    expect(s.levelSalesCents).toBe(60_000);
    expect(s.currentRate).toBe(0.15);
  });

  test("a fixed rate overrides the levels", () => {
    const s = buildStatement(
      [order("a", "2026-11-01", 3000)],
      { fixedRate: 0.12 },
      [],
      settings,
      "2027-01-05",
    );
    expect(s.eligible[0]?.commissionCents).toBe(36_000);
    expect(s.currentRate).toBe(0.12);
  });

  test("each order earns under the terms in force on its sale date", () => {
    const ruleOn = (day: string) =>
      day < "2027-01-16"
        ? { fixedRate: 0.1, levels: [] }
        : { fixedRate: 0.15, levels: [] };
    const rated = rateConversions(
      [
        order("before", "2027-01-15", 100),
        order("on", "2027-01-16", 100),
        order("after", "2027-02-01", 100),
      ],
      { fixedRate: 0.15, ruleOn },
      [],
    );
    expect(rated.conversions.map((r) => [r.id, r.rate, r.commissionCents])).toEqual([
      ["before", 0.1, 1000],
      ["on", 0.15, 1500],
      ["after", 0.15, 1500],
    ]);
    expect(rated.currentRate).toBe(0.15);
  });

  test("an approved commission keeps its rate when an earlier order arrives later", () => {
    const frozen = new Map([["b", 0.15]]);
    const rated = rateConversions(
      [order("late", "2026-10-01", 600), order("b", "2026-11-02", 40)],
      { frozenRates: frozen },
      levels,
    );
    expect(rated.conversions.map((r) => [r.id, r.rate])).toEqual([
      ["late", 0.1],
      ["b", 0.15],
    ]);
  });

  test("approved conversions set the level for the ones after them", () => {
    const rated = rateConversions(
      [
        { ...order("a", "2026-11-01", 500), approved: true },
        order("b", "2026-11-02", 40),
        order("c", "2026-11-03", 40, false),
      ],
      {},
      levels,
    );
    expect(rated.conversions.map((r) => [r.id, r.rate])).toEqual([
      ["a", 0.1],
      ["b", 0.15],
    ]);
    expect(rated.lifetimeSalesCents).toBe(54_000);
    expect(rated.levelSalesCents).toBe(50_000);
  });

  test("an excluded conversion marked approved never counts", () => {
    const rated = rateConversions(
      [
        { ...order("a", "2026-11-01", 600, false), approved: true },
        order("b", "2026-11-02", 40),
      ],
      {},
      levels,
    );
    expect(rated.conversions.map((r) => r.rate)).toEqual([0.1]);
    expect(rated.levelSalesCents).toBe(0);
  });

  test("a statement keeps approved flags it is given over the hold", () => {
    // Past its hold but not approved yet, and approved early by hand
    const s = buildStatement(
      [
        { ...order("a", "2026-11-01", 100), approved: false },
        { ...order("b", "2026-12-20", 100), approved: true },
      ],
      jane,
      [],
      settings,
      "2027-01-05",
    );
    expect(s.pending.map((p) => p.id)).toEqual(["a"]);
    expect(s.eligible.map((e) => e.id)).toEqual(["b"]);
  });

  test("hold is whole UTC days from the sale date", () => {
    expect(isDue("2026-11-01", "2026-12-01", 30)).toBe(true);
    expect(isDue("2026-11-02", "2026-12-01", 30)).toBe(false);
  });

  test("commission rounds half up to the cent", () => {
    const r = rateConversions(
      [{ ...order("h", "2026-01-01", 0), baseCents: 2675 }],
      { fixedRate: 0.1 },
      levels,
    );
    expect(r.conversions[0]?.commissionCents).toBe(268);
    expect(commissionCents(1005, 0.15)).toBe(151);
    expect(commissionCents(333, 0.1)).toBe(33);
  });
});
