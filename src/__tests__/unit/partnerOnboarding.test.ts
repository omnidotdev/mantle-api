import { describe, expect, test } from "bun:test";

import { agreementBlanks, fillPartnerAgreement } from "lib/partners/agreement";
import { countersignLabel, coverText } from "lib/partners/onboarding";
import { onboardingSignUrl } from "lib/signet/links";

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
      "[10]",
      "[PAYMENT METHOD]",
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

/** The company's countersignature on the agreement, after the partner's */
describe("partner onboarding countersignature", () => {
  test("is labeled with the company's legal name, by the owner", () => {
    expect(
      countersignLabel(" MatterForge LLC ", {
        name: "Jane Owner",
        email: "jane@example.com",
      }),
    ).toBe("MatterForge LLC, by Jane Owner");
  });

  test("adds the signer's title when the workspace sets one", () => {
    expect(
      countersignLabel(
        "MatterForge LLC",
        { name: "Brian Cooper", email: "brian@example.com" },
        " Owner ",
      ),
    ).toBe("MatterForge LLC, by Brian Cooper, Owner");
    expect(
      countersignLabel(
        "MatterForge LLC",
        { name: "Brian Cooper", email: "brian@example.com" },
        "  ",
      ),
    ).toBe("MatterForge LLC, by Brian Cooper");
    expect(
      countersignLabel(null, { name: "Jane Owner", email: "j@x.test" }, "CEO"),
    ).toBe("Jane Owner, CEO");
  });

  test("falls back to the owner's email, and to the owner alone", () => {
    expect(countersignLabel("MatterForge LLC", { email: "jane@example.com" })).toBe(
      "MatterForge LLC, by jane@example.com",
    );
    expect(countersignLabel(null, { name: "Jane Owner", email: "j@x.test" })).toBe(
      "Jane Owner",
    );
  });

  test("links the owner to sign in Signet only while it waits for them", () => {
    const waiting = {
      documentId: "doc-1",
      partnerSignedOn: "2026-12-12",
      agreementSignedOn: null,
    };
    expect(onboardingSignUrl("https://signet.test/", waiting)).toBe(
      "https://signet.test/documents/doc-1/sign",
    );
    expect(
      onboardingSignUrl("https://signet.test", {
        ...waiting,
        partnerSignedOn: null,
      }),
    ).toBeNull();
    expect(
      onboardingSignUrl("https://signet.test", {
        ...waiting,
        agreementSignedOn: "2026-12-14",
      }),
    ).toBeNull();
    expect(onboardingSignUrl(undefined, waiting)).toBeNull();
  });
});
