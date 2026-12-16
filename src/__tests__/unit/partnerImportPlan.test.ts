import { describe, expect, test } from "bun:test";

import { parseCsv, readEtsyOrders } from "lib/partners/etsyCsv";
import { planEtsyImport } from "lib/partners/importPlan";

import { ETSY_CSV } from "../fixtures/etsy/ordersExport";

import type {
  ExistingConversion,
  ImportPlan,
  ReviewReason,
} from "lib/partners/importPlan";

const orders = readEtsyOrders(parseCsv(ETSY_CSV));
const codes = [{ code: "JANE10", referralCodeId: "rc1", partnerId: "p1" }];
const jane = {
  id: "p1",
  startedOn: "2026-11-01",
  endedOn: null,
  ownBuyerIds: [] as string[],
};

type Input = Parameters<typeof planEtsyImport>[0];

const plan = (overrides: Partial<Input> = {}) =>
  planEtsyImport({
    orders,
    codes,
    partners: [jane],
    existing: new Map(),
    syncedOrders: new Map(),
    program: { currency: "USD" },
    ...overrides,
  });

const existing = (
  id: string,
  overrides: Partial<ExistingConversion> = {},
): ExistingConversion => ({
  id: `c${id}`,
  partnerId: "p1",
  state: "counted",
  importedBaseCents: 0,
  reviewReason: null,
  decidedAt: null,
  commissionStatus: "pending",
  ...overrides,
});

/** What the database holds after applying a plan */
const apply = (
  result: ImportPlan,
  before: ReadonlyMap<string, ExistingConversion> = new Map(),
) => {
  const after = new Map(before);
  for (const i of result.inserts)
    after.set(i.externalOrderId, {
      id: `c${i.externalOrderId}`,
      partnerId: i.partnerId,
      state: i.state,
      importedBaseCents: i.baseCents,
      reviewReason: i.reviewReason,
      decidedAt: null,
      commissionStatus: i.state === "counted" ? "pending" : null,
    });
  return after;
};

const reasons = (result: ImportPlan) =>
  Object.fromEntries(
    result.review.map((r): [string, ReviewReason] => [r.externalOrderId, r.reason]),
  );

describe("Etsy import planner", () => {
  test("a new coded row for a known code becomes a counted insert", () => {
    const result = plan();
    const first = result.inserts.find((i) => i.externalOrderId === "1001");
    expect(first).toEqual({
      externalOrderId: "1001",
      partnerId: "p1",
      referralCodeId: "rc1",
      code: "JANE10",
      occurredOn: "2026-11-01",
      baseCents: 2700,
      currency: "USD",
      state: "counted",
      reviewReason: null,
      facts: { orderValue: 30, discount: 3, orderTotal: 34, adjustedTotal: null },
    });
    expect(result.inserts.map((i) => [i.externalOrderId, i.state])).toEqual([
      ["1001", "counted"],
      ["1002", "counted"],
      ["1003", "review"],
    ]);
    expect(result.perPartner).toEqual([
      { partnerId: "p1", newCount: 3, newBaseCents: 7200 },
    ]);
  });

  test("an unknown code is reported with its order count, never inserted", () => {
    const extra = readEtsyOrders(
      parseCsv(
        "Sale Date,Order ID,Coupon Code,Order Value\n11/09/26,2001,other,5\n11/09/26,2002,SALE,5\n",
      ),
    );
    const result = plan({ orders: [...orders, ...extra] });
    expect(result.unmatchedCodes).toEqual([
      { code: "OTHER", orders: 2 },
      { code: "SALE", orders: 1 },
    ]);
    expect(result.inserts.some((i) => i.code !== "JANE10")).toBe(false);
  });

  test("rows outside the partner's dates are counted, not inserted", () => {
    const result = plan({
      partners: [{ ...jane, startedOn: "2026-11-02", endedOn: "2026-11-20" }],
    });
    expect(result.beforeStart).toEqual(["1001", "1002"]);
    expect(result.inserts.map((i) => i.externalOrderId)).toEqual(["1003"]);
  });

  test("importing the same file twice changes nothing the second time", () => {
    const first = plan();
    const second = plan({ existing: apply(first) });
    expect(second.inserts).toEqual([]);
    expect(second.updates).toEqual([]);
    expect(second.review).toEqual([]);
    expect(second.unchanged).toEqual(["1001", "1002", "1003"]);
  });

  test("an order twice in one upload is planned once", () => {
    const result = plan({ orders: [...orders, ...orders] });
    expect(result.inserts).toHaveLength(3);
    expect(result.unmatchedCodes).toEqual([{ code: "OTHER", orders: 1 }]);
  });

  test("a counted order that turns adjusted goes to review and its pending commission is reversed", () => {
    const result = plan({
      existing: new Map([["1003", existing("1003", { importedBaseCents: 1800 })]]),
    });
    expect(result.updates).toEqual([
      {
        conversionId: "c1003",
        externalOrderId: "1003",
        partnerId: "p1",
        state: "review",
        reviewReason: "adjusted",
        baseCents: 1800,
        facts: { orderValue: 20, discount: 2, orderTotal: 24, adjustedTotal: 0 },
        clearsDecision: false,
        commission: { action: "reverse", reason: "adjusted" },
      },
    ]);
    expect(reasons(result)).toEqual({ "1003": "adjusted" });
  });

  test("a changed base on a pending commission is taken as is and re-rated", () => {
    const result = plan({
      existing: new Map([["1001", existing("1001", { importedBaseCents: 2500 })]]),
    });
    const [update] = result.updates;
    expect(update?.state).toBe("counted");
    expect(update?.baseCents).toBe(2700);
    expect(update?.commission).toEqual({ action: "keep" });
  });

  test("a changed base on an approved commission goes to review, since approved amounts never change", () => {
    const result = plan({
      existing: new Map([
        [
          "1001",
          existing("1001", { importedBaseCents: 2500, commissionStatus: "approved" }),
        ],
      ]),
    });
    expect(result.updates[0]?.state).toBe("review");
    expect(result.updates[0]?.commission).toEqual({
      action: "reverse",
      reason: "adjusted",
    });
  });

  test("synced cancelled and refunded orders go to review", () => {
    const result = plan({
      syncedOrders: new Map([
        ["1001", { status: "cancelled", etsyStatus: "Canceled" }],
        ["1002", { status: "completed", etsyStatus: "Partially Refunded" }],
        ["1005", { status: "completed", etsyStatus: "Completed" }],
      ]),
    });
    expect(reasons(result)).toEqual({
      "1001": "cancelled",
      "1002": "refunded",
      "1003": "adjusted",
    });
    // 1005 has no partner code, so it does not verify an attribution
    expect(result.verifiedAgainstSync).toBe(2);
    expect(result.perPartner).toEqual([
      { partnerId: "p1", newCount: 3, newBaseCents: 0 },
    ]);
  });

  test("a fully refunded order reads as refunded even though it syncs as cancelled", () => {
    const result = plan({
      syncedOrders: new Map([
        ["1001", { status: "cancelled", etsyStatus: "fully refunded" }],
      ]),
    });
    expect(reasons(result)["1001"]).toBe("refunded");
  });

  test("a partner's own purchase goes to review", () => {
    const result = plan({ partners: [{ ...jane, ownBuyerIds: ["b1"] }] });
    expect(reasons(result)["1001"]).toBe("self_referral");
  });

  test("a currency other than the program's goes to review", () => {
    const result = plan({ program: { currency: "eur" } });
    expect(reasons(result)).toEqual({
      "1001": "currency",
      "1002": "currency",
      "1003": "adjusted",
    });
  });

  test("a human decision stands until Etsy's facts change", () => {
    const decided = new Map([
      [
        "1001",
        existing("1001", {
          importedBaseCents: 2700,
          state: "excluded",
          decidedAt: "2026-12-01T00:00:00Z",
          commissionStatus: "reversed",
        }),
      ],
      [
        "1003",
        existing("1003", {
          importedBaseCents: 1800,
          reviewReason: "adjusted",
          decidedAt: "2026-12-01T00:00:00Z",
          commissionStatus: "approved",
        }),
      ],
    ]);
    const same = plan({ existing: decided });
    expect(same.updates).toEqual([]);
    expect(same.unchanged).toEqual(["1001", "1003"]);

    const changed = plan({
      existing: decided,
      syncedOrders: new Map([
        ["1001", { status: "completed", etsyStatus: "Partially Refunded" }],
        ["1003", { status: "cancelled", etsyStatus: "Canceled" }],
      ]),
    });
    expect(
      changed.updates.map((u) => [
        u.externalOrderId,
        u.state,
        u.reviewReason,
        u.clearsDecision,
        u.commission,
      ]),
    ).toEqual([
      ["1001", "review", "refunded", true, { action: "keep" }],
      ["1003", "review", "cancelled", true, { action: "reverse", reason: "refund" }],
    ]);
  });

  test("an excluded conversion whose base changes returns to review even with clean facts", () => {
    const result = plan({
      existing: new Map([
        [
          "1002",
          existing("1002", {
            importedBaseCents: 4000,
            state: "excluded",
            decidedAt: "2026-12-01T00:00:00Z",
            commissionStatus: "reversed",
          }),
        ],
      ]),
    });
    expect(result.updates[0]?.state).toBe("review");
    expect(result.updates[0]?.reviewReason).toBe("adjusted");
  });

  test("a paid commission's order that turns adjusted goes to review and stays paid", () => {
    const result = plan({
      existing: new Map([
        [
          "1003",
          existing("1003", { importedBaseCents: 1800, commissionStatus: "paid" }),
        ],
      ]),
    });
    expect(result.updates[0]?.state).toBe("review");
    expect(result.updates[0]?.commission).toEqual({ action: "keep" });
  });

  test("an order in review for an import-found reason is counted again once it clears", () => {
    const result = plan({
      existing: new Map([
        [
          "1001",
          existing("1001", {
            importedBaseCents: 2700,
            state: "review",
            reviewReason: "cancelled",
            commissionStatus: "reversed",
          }),
        ],
      ]),
    });
    expect(result.updates[0]?.state).toBe("counted");
    expect(result.updates[0]?.commission).toEqual({ action: "reopen" });
  });

  test("an existing conversion stays attributed after its code is retired", () => {
    const result = plan({
      codes: [],
      existing: new Map([["1001", existing("1001", { importedBaseCents: 2700 })]]),
    });
    expect(result.unchanged).toEqual(["1001"]);
    expect(result.unmatchedCodes).toEqual([
      { code: "JANE10", orders: 2 },
      { code: "OTHER", orders: 1 },
    ]);
  });

  test("codes of partners in another program are not reported as shop-wide promos", () => {
    const result = plan({ otherProgramCodes: new Set(["OTHER"]) });
    expect(result.unmatchedCodes).toEqual([]);
    expect(result.inserts.map((i) => i.code)).toEqual([
      "JANE10",
      "JANE10",
      "JANE10",
    ]);
  });
});
