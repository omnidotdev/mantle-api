import { describe, expect, test } from "bun:test";

import {
  agreementBlanks,
  coverText,
  fillPartnerAgreement,
} from "lib/partners/onboarding";

/** The agreement Signet gets as the onboarding request's cover document */
describe("partner onboarding agreement", () => {
  const terms = [
    "# Partner Agreement",
    "",
    "Between **Northwind Goods LLC** and **[PARTNER NAME]**, starting **[START DATE]**.",
    "Code `[CODE]` gives **[10]% off**, paid by **[PAYMENT METHOD]**.",
    "",
    "",
    "",
    "**Northwind Goods LLC**: ____________________  Date: __________",
    "",
    "**[PARTNER NAME]**: ____________________  Date: __________",
    "",
  ].join("\n");

  test("fills the partner's details the way the partner page does", () => {
    const filled = fillPartnerAgreement(terms, {
      partnerName: " Jane Doe ",
      code: "JANE10",
      startDate: "2026-10-01",
      paymentMethod: "PayPal",
      discountPercent: 10,
    });

    expect(filled).toContain("**Jane Doe**, starting **October 1, 2026**");
    expect(filled).toContain("Code `JANE10` gives **10% off**, paid by **PayPal**");
    expect(agreementBlanks(filled)).toEqual([]);
  });

  test("leaves a blank whose value is missing, and lists it", () => {
    const filled = fillPartnerAgreement(terms, {
      partnerName: "Jane Doe",
      code: null,
      startDate: "2026-10-01",
      paymentMethod: "  ",
      discountPercent: null,
    });

    expect(agreementBlanks(filled)).toEqual([
      "[CODE]",
      "[PAYMENT METHOD]",
      "[10]",
    ]);
  });

  test("drops the signature blanks, since Signet adds its own lines", () => {
    const cover = coverText(terms);

    expect(cover).not.toContain("____");
    expect(cover).not.toMatch(/\n{3,}/);
    expect(cover.startsWith("# Partner Agreement\n")).toBe(true);
    expect(cover.endsWith("**[PAYMENT METHOD]**.\n")).toBe(true);
  });
});
