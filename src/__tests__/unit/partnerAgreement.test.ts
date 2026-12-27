import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  fillPartnerAgreement,
  paymentMethodMidSentence,
} from "lib/partners/agreement";
import { agreementSnapshot, agreementVersion } from "lib/partners/onboarding";

describe("paymentMethodMidSentence", () => {
  test("lowercases a sentence-case method, keeping acronyms", () => {
    expect(paymentMethodMidSentence("Bank transfer (ACH)")).toBe(
      "bank transfer (ACH)",
    );
    expect(paymentMethodMidSentence("Check")).toBe("check");
    expect(paymentMethodMidSentence(" Direct deposit ")).toBe("direct deposit");
  });

  test("keeps names with capitals of their own and acronyms as written", () => {
    expect(paymentMethodMidSentence("PayPal")).toBe("PayPal");
    expect(paymentMethodMidSentence("Zelle")).toBe("Zelle");
    expect(paymentMethodMidSentence("Venmo")).toBe("Venmo");
    expect(paymentMethodMidSentence("Zelle to your phone")).toBe("Zelle to your phone");
    expect(paymentMethodMidSentence("Cash App")).toBe("Cash App");
    expect(paymentMethodMidSentence("ACH")).toBe("ACH");
    expect(paymentMethodMidSentence("bank transfer")).toBe("bank transfer");
  });

  test("fills the agreement's payment method mid-sentence", () => {
    expect(
      fillPartnerAgreement("Paid by **[PAYMENT METHOD]**.", {
        partnerName: null,
        code: null,
        startDate: null,
        paymentMethod: "Bank transfer (ACH)",
        discountPercent: null,
      }),
    ).toBe("Paid by **bank transfer (ACH)**.");
  });
});

describe("agreementVersion", () => {
  test("reads a Version line, with or without emphasis", () => {
    expect(agreementVersion("# Terms\n\nVersion 3\n\nBody")).toBe("3");
    expect(agreementVersion("**Version 2026-12-01**")).toBe("2026-12-01");
    expect(agreementVersion("_Version 1.2 (December)_")).toBe("1.2 (December)");
  });

  test("is null without one, and ignores Version mid-sentence", () => {
    expect(agreementVersion("# Terms\n\nBody")).toBeNull();
    expect(agreementVersion("This Version 2 of the terms")).toBeNull();
  });

  test("a snapshot carries the text, its sha256 and version", () => {
    expect(agreementSnapshot("Version 1\n")).toEqual({
      text: "Version 1\n",
      sha256: createHash("sha256").update("Version 1\n").digest("hex"),
      version: "1",
    });
  });
});
