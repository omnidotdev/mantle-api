import { describe, expect, test } from "bun:test";

import {
  brandName,
  formatMoney,
  inviteEmail,
  inviteTemplate,
  missingWelcomeBlanks,
  ownerDigest,
  payoutStatement,
} from "lib/partners/emails";

import type { DigestFacts, StatementFacts } from "lib/partners/emails";

/**
 * The Partners module's emails, built from plain facts: the owner's monthly
 * digest and the partner's payment statement
 */

const quiet: DigestFacts = {
  day: "2026-12-01",
  currency: "USD",
  due: [],
  unsigned: [],
  reviewCount: 0,
  unimportedCouponOrders: 0,
  lastImportedOrderOn: null,
  couponsToTurnOff: [],
  codesUsedAfterEnd: [],
  unsentStatements: [],
  reimportFrom: null,
  taxForms: null,
};

describe("ownerDigest", () => {
  test("is skipped when there is nothing to do", () => {
    expect(ownerDigest(quiet, "MatterForge")).toBeNull();
    expect(
      ownerDigest(
        { ...quiet, day: "2027-01-01", taxForms: { year: 2026, thresholdCents: 200000, partners: [] } },
        "MatterForge",
      ),
    ).toBeNull();
  });

  test("lists what the program needs, with what still blocks each payment", () => {
    const email = ownerDigest(
      {
        ...quiet,
        due: [
          { name: "Jane Doe", owedCents: 6200, agreementSigned: true, taxFormReceived: true, final: false },
          { name: "Ann", owedCents: 2500, agreementSigned: false, taxFormReceived: false, final: false },
        ],
        unsigned: ["Ann"],
        reviewCount: 3,
        unimportedCouponOrders: 1,
        lastImportedOrderOn: "2026-11-20",
        couponsToTurnOff: [{ code: "ANN10", partnerName: "Ann", reason: "partner_paused" }],
        codesUsedAfterEnd: [{ code: "OLD10", orders: 2, latestOn: "2026-11-28" }],
      },
      "MatterForge",
    )!;

    expect(email.subject).toBe("Partner program to-do for December 2026");
    expect(email.text).toContain("- Jane Doe: $62.00");
    expect(email.text).toContain(
      "- Ann: $25.00 (waiting on: signed agreement, tax form)",
    );
    expect(email.text).toContain("Agreements not signed yet\n- Ann");
    expect(email.text).toContain("3 orders are held for review");
    expect(email.text).toContain(
      "1 order with a coupon came in after Nov 20, 2026, the last day you imported",
    );
    expect(email.text).toContain("- ANN10 (Ann, partner paused)");
    expect(email.text).toContain("- OLD10: 2 orders, latest Nov 28, 2026");
    expect(email.text).not.toContain("1099");
    expect(email.html).toContain("<h3>Ready to pay</h3>");
  });

  test("lists Halo discount codes to turn off apart from Etsy coupons", () => {
    const email = ownerDigest(
      {
        ...quiet,
        couponsToTurnOff: [
          { code: "ANN", partnerName: "Ann", reason: "code_off", channel: "halo" },
          { code: "BEA", partnerName: "Bea", reason: "partner_ended", channel: "etsy" },
        ],
        codesUsedAfterEnd: [
          { code: "ANN", orders: 1, latestOn: "2026-11-28", channel: "halo" },
        ],
      },
      "Aerial",
    )!;

    expect(email.text).toContain("Etsy coupons to turn off\n- BEA");
    expect(email.text).toContain("Halo discount codes to turn off\n- ANN");
    expect(email.text).toContain("Turn these off in Halo, then mark each one off in Mantle.");
    expect(email.text).toContain("Turn the discount code off in Halo if it is still on.");
  });

  test("says where to turn off codes used late when they are on both Etsy and Halo", () => {
    const email = ownerDigest(
      {
        ...quiet,
        codesUsedAfterEnd: [
          { code: "ANN", orders: 1, latestOn: "2026-11-28", channel: "halo" },
          { code: "BEA", orders: 2, latestOn: "2026-11-20", channel: "etsy" },
        ],
      },
      "Aerial",
    )!;

    expect(email.text).toContain(
      "Turn each code off in Etsy or Halo, wherever it is still on.",
    );
  });

  test("lists 1099-NEC partners in January at that year's threshold and escapes names in html", () => {
    const email = ownerDigest(
      {
        ...quiet,
        day: "2027-01-01",
        taxForms: {
          year: 2026,
          thresholdCents: 200000,
          partners: [{ name: "Tom <& Co>", paidCents: 210000, nonCashCents: 0 }],
        },
      },
      "MatterForge",
    )!;

    expect(email.subject).toBe("Partner program to-do for January 2027");
    expect(email.text).toContain("1099-NEC forms for 2026\n- Tom <& Co>: $2,100.00 paid");
    expect(email.text).toContain("paid $2,000 or more in 2026");
    expect(email.text).not.toContain("$600");
    expect(email.html).toContain("Tom &lt;&amp; Co&gt;");
    expect(email.html).not.toContain("Tom <& Co>");

    const earlier = ownerDigest(
      {
        ...quiet,
        day: "2026-01-01",
        taxForms: {
          year: 2025,
          thresholdCents: 60000,
          partners: [{ name: "Tom", paidCents: 61000, nonCashCents: 0 }],
        },
      },
      "MatterForge",
    )!;
    expect(earlier.text).toContain("paid $600 or more in 2025");
  });

  test("says how much of a 1099-NEC partner's pay was free products or plan access", () => {
    const email = ownerDigest(
      {
        ...quiet,
        day: "2027-01-01",
        taxForms: {
          year: 2026,
          thresholdCents: 200000,
          partners: [
            { name: "Ann", paidCents: 210000, nonCashCents: 30000 },
            { name: "Tom", paidCents: 250000, nonCashCents: 0 },
          ],
        },
      },
      "Aerial",
    )!;

    expect(email.text).toContain(
      "- Ann: $2,100.00 paid, $300.00 of it in free products or plan access\n- Tom: $2,500.00 paid",
    );
    expect(email.text).toContain(
      "counting the retail value of free products and plan access they were given",
    );
  });

  test("flags an ended partner's final payment, unsent statements and the export to import", () => {
    const email = ownerDigest(
      {
        ...quiet,
        due: [
          { name: "Ann", owedCents: 900, agreementSigned: true, taxFormReceived: true, final: true },
        ],
        unsentStatements: [{ name: "Jane Doe", paidOn: "2026-11-05", amountCents: 6200 }],
        reimportFrom: "2026-10-17",
      },
      "MatterForge",
    )!;

    expect(email.text).toContain("- Ann: $9.00, final payment due");
    expect(email.text).toContain("paid even below the minimum");
    expect(email.text).toContain(
      "Payment statements not sent\n- Jane Doe: $62.00 paid Nov 5, 2026",
    );
    expect(email.text).toContain(
      "Import Etsy's Orders export covering Oct 17, 2026 through today",
    );
  });
});

describe("payoutStatement", () => {
  const facts: StatementFacts = {
    partnerName: "Jane Doe",
    workspaceName: "MatterForge",
    currency: "USD",
    paidOn: "2026-12-05",
    amountCents: 2650,
    method: "PayPal",
    reference: "TX-1",
    orders: [
      { occurredOn: "2026-11-02", orderNumber: "1001", saleCents: 10000, rate: 0.15, commissionCents: 1500 },
      { occurredOn: "2026-11-03", orderNumber: "1002", saleCents: 9000, rate: 0.125, commissionCents: 1125 },
    ],
    clawbacks: [],
  };

  test("lists the orders the payment covers", () => {
    const email = payoutStatement(facts);

    expect(email.subject).toBe("Your partner payment from MatterForge");
    expect(email.text).toStartWith(
      "Hi Jane Doe, MatterForge sent you $26.50 on Dec 5, 2026 (PayPal, reference TX-1).",
    );
    expect(email.text).toContain(
      "- Nov 2, 2026, order 1001: $100.00 sale, 15% = $15.00",
    );
    expect(email.text).toContain("12.5% = $11.25");
    expect(email.text).not.toContain("Refunded after");
  });

  test("calls a subscription program's sales invoices", () => {
    const email = payoutStatement({
      ...facts,
      orders: [
        { occurredOn: "2026-11-02", orderNumber: "in_1", channel: "omni", saleCents: 2900, rate: 0.2, commissionCents: 580 },
      ],
      clawbacks: [
        { occurredOn: "2026-10-02", orderNumber: "in_0", channel: "omni", commissionCents: 182 },
      ],
    });

    expect(email.text).toContain("Invoices covered");
    expect(email.text).toContain(
      "- Nov 2, 2026, invoice in_1: $29.00 paid, 20% = $5.80",
    );
    expect(email.text).toContain("- Oct 2, 2026, invoice in_0: -$1.82");
    expect(email.text).toContain(
      "These invoices were refunded after their commission was paid",
    );
    expect(email.text).not.toMatch(/\border\b/i);
  });

  test("shows commissions taken off for refunds after an earlier payment", () => {
    const email = payoutStatement({
      ...facts,
      method: null,
      reference: null,
      clawbacks: [{ occurredOn: "2026-10-10", orderNumber: "0990", commissionCents: 300 }],
    });

    expect(email.text).toContain("sent you $26.50 on Dec 5, 2026.");
    expect(email.text).toContain(
      "Refunded after an earlier payment\n- Oct 10, 2026, order 0990: -$3.00",
    );
  });

  test("lists chargebacks and other take-backs apart from refunds", () => {
    const email = payoutStatement({
      ...facts,
      clawbacks: [
        { occurredOn: "2026-10-10", orderNumber: "0990", commissionCents: 300 },
        { occurredOn: "2026-10-12", orderNumber: "0991", commissionCents: 150, reason: "chargeback" },
        { occurredOn: "2026-10-14", orderNumber: "0992", commissionCents: 200, reason: "other" },
      ],
    });

    expect(email.text).toContain(
      "Refunded after an earlier payment\n- Oct 10, 2026, order 0990: -$3.00",
    );
    expect(email.text).toContain(
      "Charged back after an earlier payment\n- Oct 12, 2026, order 0991: -$1.50",
    );
    expect(email.text).toContain(
      "If a chargeback is won, its commission is paid again on a later payment.",
    );
    expect(email.text).toContain(
      "Taken back after an earlier payment\n- Oct 14, 2026, order 0992: -$2.00",
    );
    expect(email.text).not.toContain("order 0990: -$3.00\n- ");
    expect(email.text).not.toContain("order 0991: -$1.50\n- ");
  });
});

test("formatMoney writes the currency", () => {
  expect(formatMoney(620, "USD")).toBe("$6.20");
  expect(formatMoney(100000, "EUR")).toBe("€1,000.00");
});

describe("brandName", () => {
  test("drops the legal-entity suffix", () => {
    expect(brandName("MatterForge LLC")).toBe("MatterForge");
    expect(brandName("MatterForge, LLC")).toBe("MatterForge");
    expect(brandName("Acme Widgets Inc.")).toBe("Acme Widgets");
    expect(brandName("Acme L.L.C.")).toBe("Acme");
    expect(brandName("  Acme Ltd  ")).toBe("Acme");
  });

  test("keeps names without a suffix", () => {
    expect(brandName("MatterForge")).toBe("MatterForge");
    expect(brandName("Costco")).toBe("Costco");
    expect(brandName("Inc Magazine")).toBe("Inc Magazine");
  });

  test("keeps a name that is only a suffix", () => {
    expect(brandName("LLC")).toBe("LLC");
  });
});

describe("inviteEmail", () => {
  const shop = { etsyShop: "matterforgeco", linkSite: null };
  const halo = { etsyShop: null, linkSite: null };
  const omni = {
    etsyShop: null,
    linkSite: "https://omni.dev",
    recurringMonths: 12,
  };
  const common = {
    "[NAME]": "{{firstName}}",
    "[RATE]": "10%",
    "[MINIMUM]": "$25",
    "[HOLD DAYS]": "30",
    "[SENDER]": "Brian",
  };

  test("offers a shop code with its discount on the products it covers", () => {
    const values = { ...common, "[BRAND]": "Aerial", "[DISCOUNT]": "10%" };
    for (const program of [shop, halo]) {
      expect(missingWelcomeBlanks(inviteTemplate(program), values)).toEqual([]);
      const { subject, text } = inviteEmail(program, values);

      expect(subject).toBe("Partnering with Aerial");
      expect(text).toContain(
        "your own code that gives your audience 10% off the products it covers, and you earn 10% of what they pay for those products, before shipping and tax",
      );
      expect(text).toContain("after a 30-day window for returns");
      expect(text).not.toContain("anything in");
      expect(text).not.toMatch(/\[[A-Z ]+\]/);
    }
  });

  test("offers a link program a link and plan commission for its months, with no discount", () => {
    const values = { ...common, "[BRAND]": "Omni", "[MONTHS]": "12" };
    expect(missingWelcomeBlanks(inviteTemplate(omni), values)).toEqual([]);
    const { text } = inviteEmail(omni, values);

    expect(text).toContain("You'd get your own link to share.");
    expect(text).toContain(
      "you earn 10% of what they pay for Omni plans for 12 months from their first payment",
    );
    expect(text).toContain("statement listing its invoices");
    expect(text).not.toMatch(/discount|% off|code/i);
    expect(text).not.toMatch(/\[[A-Z ]+\]/);
  });

  test("offers a link program without recurring months its first payment alone, with no blank for months", () => {
    const firstOnly = { ...omni, recurringMonths: null };
    const values = { ...common, "[BRAND]": "Omni", "[MONTHS]": null };
    expect(missingWelcomeBlanks(inviteTemplate(firstOnly), values)).toEqual([]);
    const { text } = inviteEmail(firstOnly, values);

    expect(text).toContain(
      "When someone clicks it and makes a new Omni account within 30 days, you earn 10% of their first payment for Omni plans. Usage charges",
    );
    expect(text).not.toMatch(/months|\[[A-Z ]+\]/);
  });

  test("offers a Halo program the shop invite, even with a link site", () => {
    const values = { ...common, "[BRAND]": "Aerial", "[DISCOUNT]": "10%" };
    const { text } = inviteEmail({ ...omni, haloStoreId: "store-1" }, values);
    expect(text).toContain("your own code that gives your audience 10% off");
    expect(text).not.toContain("your own link to share");
  });

  test("asks for disclosure on every post about the brand, free product included", () => {
    for (const [program, values, gift, share] of [
      [shop, { ...common, "[BRAND]": "MatterForge", "[DISCOUNT]": "10%" }, "free products", "your code"],
      [omni, { ...common, "[BRAND]": "Omni", "[MONTHS]": "12" }, "free access", "your link"],
    ] as const) {
      const { text } = inviteEmail(program, values);
      expect(text).toContain(
        `Anything you post about ${values["[BRAND]"]} has to say up front that you're a partner (#ad works), including posts about ${gift} and posts that don't share ${share}.`,
      );
      expect(text).not.toContain("only requirement");
    }
  });

  test("names the blanks a program cannot fill", () => {
    expect(
      missingWelcomeBlanks(inviteTemplate(shop), {
        ...common,
        "[BRAND]": "MatterForge",
        "[RATE]": null,
      }),
    ).toEqual(["[DISCOUNT]", "[RATE]"]);
    expect(
      missingWelcomeBlanks(inviteTemplate(omni), {
        ...common,
        "[BRAND]": "Omni",
        "[DISCOUNT]": null,
      }),
    ).toEqual(["[MONTHS]"]);
  });
});
