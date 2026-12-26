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

// 1003 refunded to 0: refunded in full
const refundedInFull = readEtsyOrders(
  parseCsv(ETSY_CSV.replace("24.00,12.00", "24.00,0.00")),
);

// Partial refunds: with shipping, with neither shipping nor tax, and with an
// export that has no tax column
const partial = readEtsyOrders(
  parseCsv(`Sale Date,Order ID,Coupon Code,Currency,Order Value,Discount Amount,Shipping,Shipping Discount,Sales Tax,Order Total,Adjusted Order Total
11/10/26,3001,JANE10,USD,50.00,5.00,5.00,0.00,0.00,50.00,30.00
11/11/26,3002,JANE10,USD,40.00,4.00,4.00,4.00,0.00,36.00,20.00
`).concat(
    parseCsv(`Sale Date,Order ID,Coupon Code,Currency,Order Value,Discount Amount,Shipping,Order Total,Adjusted Order Total
11/12/26,3003,JANE10,USD,40.00,4.00,0.00,36.00,20.00
`),
  ),
);
const codes = [
  { code: "JANE10", referralCodeId: "rc1", partnerId: "p1", active: true },
];
const jane = {
  id: "p1",
  startedOn: "2026-11-01",
  endedOn: null,
  pausedOn: null as string | null,
  ownBuyerIds: [] as string[],
};

type Input = Parameters<typeof planEtsyImport>[0];

const plan = (overrides: Partial<Input> = {}) =>
  planEtsyImport({
    programId: "prog1",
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
  programId: "prog1",
  partnerId: "p1",
  state: "counted",
  importedBaseCents: 0,
  importedAdjustedCents: null,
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
      programId: "prog1",
      partnerId: i.partnerId,
      state: i.state,
      // As the store reads it back: Etsy's base from the facts, before any refund
      importedBaseCents: Math.max(
        0,
        Math.round(i.facts.orderValue * 100) - Math.round(i.facts.discount * 100),
      ),
      importedAdjustedCents:
        i.facts.adjustedTotal === null
          ? null
          : Math.round(i.facts.adjustedTotal * 100),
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
      facts: {
        orderValue: 30,
        discount: 3,
        orderTotal: 34,
        adjustedTotal: null,
        shipping: 5,
        shippingDiscount: null,
        salesTax: 2,
      },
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

  test("an order on the partner's end date still counts", () => {
    const result = plan({
      partners: [{ ...jane, startedOn: "2026-11-02", endedOn: "2026-11-20" }],
    });
    expect(result.lateUses).toEqual([]);
    expect(result.inserts.map((i) => i.externalOrderId).sort()).toEqual([
      "1002",
      "1003",
    ]);
  });

  test("rows outside the partner's dates are not inserted; uses after the end are listed per code", () => {
    const result = plan({
      partners: [{ ...jane, startedOn: "2026-11-02", endedOn: "2026-11-19" }],
    });
    expect(result.beforeStart).toEqual(["1001"]);
    expect(result.lateUses).toEqual([
      {
        referralCodeId: "rc1",
        code: "JANE10",
        partnerId: "p1",
        externalOrderId: "1002",
        saleDate: "2026-11-20",
      },
    ]);
    expect(result.inserts.map((i) => i.externalOrderId)).toEqual(["1003"]);
  });

  test("a switched-off code is a late use, not a shop-wide promo", () => {
    const result = plan({ codes: [{ ...codes[0]!, active: false }] });
    expect(result.inserts).toEqual([]);
    expect(result.unmatchedCodes).toEqual([{ code: "OTHER", orders: 1 }]);
    expect(result.lateUses.map((u) => u.externalOrderId)).toEqual([
      "1001",
      "1002",
      "1003",
    ]);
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
    expect(result.updates[0]).toMatchObject({
      state: "review",
      reviewReason: "adjusted",
      commission: { action: "reverse", reason: "adjusted" },
    });
    expect(reasons(result)).toEqual({ "1003": "adjusted" });
  });

  test("a counted order refunded in full stops counting and its commission is reversed, with no review", () => {
    const result = plan({
      orders: refundedInFull,
      existing: new Map([["1003", existing("1003", { importedBaseCents: 1800 })]]),
    });
    expect(result.updates).toEqual([
      {
        conversionId: "c1003",
        externalOrderId: "1003",
        partnerId: "p1",
        state: "excluded",
        reviewReason: "refunded",
        baseCents: 1800,
        facts: {
          orderValue: 20,
          discount: 2,
          orderTotal: 24,
          adjustedTotal: 0,
          shipping: 5,
          shippingDiscount: null,
          salesTax: 1,
        },
        clearsDecision: false,
        commission: { action: "reverse", reason: "refund", includePaid: true },
      },
    ]);
    expect(result.review).toEqual([]);
    expect(result.refunded).toEqual(["1003"]);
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
      includePaid: true,
    });
  });

  test("synced cancelled orders stop counting, partly refunded ones go to review", () => {
    const result = plan({
      syncedOrders: new Map([
        ["1001", { status: "cancelled", etsyStatus: "Canceled" }],
        ["1002", { status: "completed", etsyStatus: "Partially Refunded" }],
        ["1005", { status: "completed", etsyStatus: "Completed" }],
      ]),
    });
    expect(reasons(result)).toEqual({ "1002": "refunded", "1003": "adjusted" });
    expect(result.refunded).toEqual(["1001"]);
    expect(result.inserts.find((i) => i.externalOrderId === "1001")).toMatchObject(
      { state: "excluded", reviewReason: "cancelled" },
    );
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
    expect(
      result.inserts.find((i) => i.externalOrderId === "1001"),
    ).toMatchObject({ state: "excluded", reviewReason: "refunded" });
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
          commissionStatus: null,
        }),
      ],
      [
        "1003",
        // A human counted it although Etsy showed it partly refunded
        existing("1003", {
          importedBaseCents: 1800,
          importedAdjustedCents: 1200,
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
    // The human's exclusion of 1001 stands whatever the synced order says
    expect(changed.unchanged).toEqual(["1001"]);
    expect(
      changed.updates.map((u) => [
        u.externalOrderId,
        u.state,
        u.reviewReason,
        u.clearsDecision,
        u.commission,
      ]),
    ).toEqual([
      [
        "1003",
        "excluded",
        "cancelled",
        true,
        { action: "reverse", reason: "refund", includePaid: true },
      ],
    ]);
  });

  test("a counted conversion whose base changes returns to review even with clean facts", () => {
    const result = plan({
      existing: new Map([
        [
          "1002",
          existing("1002", {
            importedBaseCents: 4000,
            decidedAt: "2026-12-01T00:00:00Z",
          }),
        ],
      ]),
    });
    expect(result.updates[0]?.state).toBe("review");
    expect(result.updates[0]?.reviewReason).toBe("adjusted");
    expect(result.updates[0]?.clearsDecision).toBe(true);
  });

  test("a human's exclusion stands when a later export prices a partial refund", () => {
    // 3002 was excluded by a human (fraud) before Etsy showed it partly refunded
    const result = plan({
      orders: partial,
      existing: new Map([
        [
          "3002",
          existing("3002", {
            importedBaseCents: 3600,
            state: "excluded",
            reviewReason: "self_referral",
            decidedAt: "2026-12-01T00:00:00Z",
            commissionStatus: null,
          }),
        ],
      ]),
    });
    expect(result.updates.find((u) => u.externalOrderId === "3002")).toEqual({
      conversionId: "c3002",
      externalOrderId: "3002",
      partnerId: "p1",
      state: "excluded",
      reviewReason: "self_referral",
      baseCents: 2000,
      facts: expect.objectContaining({ adjustedTotal: 20 }),
      clearsDecision: false,
      commission: { action: "keep" },
    });
    expect(result.reduced).toEqual([]);
    expect(result.refunded).toEqual([]);
    expect(result.review.map((r) => r.externalOrderId)).not.toContain("3002");

    // Imported again with the facts it now holds, nothing changes
    const again = plan({
      orders: partial,
      existing: new Map([
        [
          "3002",
          existing("3002", {
            importedBaseCents: 3600,
            importedAdjustedCents: 2000,
            state: "excluded",
            reviewReason: "self_referral",
            decidedAt: "2026-12-01T00:00:00Z",
            commissionStatus: null,
          }),
        ],
      ]),
    });
    expect(again.updates.find((u) => u.externalOrderId === "3002")).toBeUndefined();
    expect(again.unchanged).toContain("3002");
  });

  test("an order the import held for review, not a human, still counts on a priced partial refund", () => {
    const result = plan({
      orders: partial,
      existing: new Map([
        [
          "3002",
          existing("3002", {
            importedBaseCents: 3600,
            state: "review",
            reviewReason: "partner_paused",
            commissionStatus: null,
          }),
        ],
      ]),
    });
    expect(result.updates.find((u) => u.externalOrderId === "3002")).toMatchObject({
      state: "counted",
      reviewReason: null,
      baseCents: 2000,
      clearsDecision: false,
      commission: { action: "reopen" },
    });
    expect(result.reduced).toEqual(["3002"]);
  });

  test("a paid commission's order that turns adjusted goes to review and is taken back, for the next payout to net", () => {
    const result = plan({
      orders: partial,
      existing: new Map([
        ["3001", existing("3001", { importedBaseCents: 4500, commissionStatus: "paid" })],
      ]),
    });
    expect(result.updates[0]?.state).toBe("review");
    expect(result.updates[0]?.reviewReason).toBe("adjusted");
    expect(result.updates[0]?.commission).toEqual({
      action: "reverse",
      reason: "adjusted",
      includePaid: true,
    });
  });

  test("an order whose paid commission was taken back for review stays in review until a human counts it", () => {
    const result = plan({
      existing: new Map([
        [
          "1001",
          existing("1001", {
            importedBaseCents: 2500,
            state: "review",
            reviewReason: "adjusted",
            commissionStatus: null,
            paidTakenBack: true,
          }),
        ],
      ]),
    });
    expect(result.updates[0]).toMatchObject({
      state: "review",
      reviewReason: "adjusted",
      commission: { action: "keep" },
    });
  });

  test("a partial refund on an order with no shipping or tax counts on the reduced item total", () => {
    const fresh = plan({ orders: partial });
    expect(fresh.inserts.map((i) => [i.externalOrderId, i.state, i.baseCents])).toEqual([
      ["3001", "review", 4500],
      ["3002", "counted", 2000],
      ["3003", "review", 3600],
    ]);
    expect(fresh.reduced).toEqual(["3002"]);
    expect(reasons(fresh)).toEqual({ "3001": "adjusted", "3003": "adjusted" });

    // An already approved or paid commission is lowered to the reduced total, just the difference reversed
    for (const status of ["approved", "paid"] as const) {
      const result = plan({
        orders: partial,
        existing: new Map([
          ["3002", existing("3002", { importedBaseCents: 3600, commissionStatus: status })],
        ]),
      });
      expect(result.updates.find((u) => u.externalOrderId === "3002")).toMatchObject({
        state: "counted",
        reviewReason: null,
        baseCents: 2000,
        commission: { action: "rebase", reason: "refund" },
      });
    }

    // A pending one is simply re-rated
    const pending = plan({
      orders: partial,
      existing: new Map([["3002", existing("3002", { importedBaseCents: 3600 })]]),
    });
    expect(pending.updates.find((u) => u.externalOrderId === "3002")?.commission).toEqual({
      action: "keep",
    });

    // Importing it again changes nothing
    const again = plan({ orders: partial, existing: apply(fresh) });
    expect(again.updates).toEqual([]);
  });

  test("sales while a partner is paused wait for review", () => {
    const result = plan({ partners: [{ ...jane, pausedOn: "2026-11-15" }] });
    expect(reasons(result)).toEqual({
      "1002": "partner_paused",
      "1003": "adjusted",
    });
    expect(result.inserts.find((i) => i.externalOrderId === "1001")?.state).toBe(
      "counted",
    );
  });

  test("an order another program already holds is reported and left alone", () => {
    const result = plan({
      existing: new Map([
        ["1001", existing("1001", { programId: "prog2", importedBaseCents: 1 })],
      ]),
    });
    expect(result.otherProgram).toEqual(["1001"]);
    expect(result.updates).toEqual([]);
    expect(result.inserts.map((i) => i.externalOrderId)).toEqual(["1002", "1003"]);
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
            commissionStatus: null,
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
