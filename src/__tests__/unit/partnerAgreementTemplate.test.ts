import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  AGREEMENT_PLACEHOLDERS,
  agreementBlanks,
  agreementValues,
  fillPartnerAgreement,
  formatTermsVersion,
  formatWholeMoney,
  signerText,
} from "lib/partners/agreement";
import { countersignLabel, coverText } from "lib/partners/onboarding";

import type { AgreementFacts } from "lib/partners/agreement";

/** The canonical partner agreement every program starts from */
const template = readFileSync(
  join(import.meta.dir, "../fixtures/partnerAgreementTemplate.md"),
  "utf8",
);

const facts: AgreementFacts = {
  companyName: "Northwind Goods LLC",
  programName: "Northwind partners",
  stateOfFormation: "Minnesota",
  entityType: "limited liability company",
  privacyUrl: "northwind.example/privacy",
  partnerName: "Jane Q Doe",
  startDate: "2026-12-17",
  code: "JANE",
  discountPercent: 10,
  etsyShop: "NorthwindCo",
  rule: { rate: "0.1000", levels: null },
  holdDays: 30,
  paymentMethod: "Zelle",
  minimumPayout: "25.00",
  currency: "USD",
  termsVersion: 1,
  termsVersionDate: "2026-12-17",
  signerName: "Ann Owner",
  signerTitle: "Owner",
};

describe("the canonical partner agreement", () => {
  test("uses only blanks Mantle fills", () => {
    for (const blank of agreementBlanks(template))
      expect(AGREEMENT_PLACEHOLDERS as readonly string[]).toContain(blank);
  });

  test("is filled completely from the workspace, program and partner", () => {
    const filled = fillPartnerAgreement(template, facts);

    expect(agreementBlanks(filled)).toEqual([]);
    expect(filled).toStartWith("# Northwind Goods Partner Agreement\n");
    expect(filled).toContain(
      'This agreement is between **Northwind Goods LLC**, a Minnesota limited liability company ("Northwind Goods", "we" or "us"), and **Jane Q Doe** ("you"). It starts on December 17, 2026.',
    );
    expect(filled).toContain(
      "Your code is `JANE`. It gives your audience 10% off at the Northwind Goods Etsy shop",
    );
    expect(filled).toContain(
      "This link applies it for them: `https://northwindco.etsy.com?coupon=JANE`",
    );
    expect(filled).toContain("You earn 10% of the item total");
    expect(filled).toContain("Each order is held for 30 days");
    expect(filled).toContain(
      "We pay once a month in US dollars by Zelle when your balance reaches $25.",
    );
    expect(filled).toContain("even if it's under $25.");
    expect(filled).toContain("(northwind.example/privacy)");
    expect(filled).toContain("- Minnesota law governs this agreement,");
    expect(filled).not.toContain("Version");
    expect(filled).toContain(
      "__________\\\nAnn Owner\\\nOwner\\\nNorthwind Goods LLC\n",
    );
  });

  test("names the company's signer the way Signet's countersignature does", () => {
    const filled = fillPartnerAgreement(template, facts);
    const label = countersignLabel(
      facts.companyName,
      { name: "Ann Owner", email: "ann@northwind.example" },
      facts.signerTitle,
    );

    expect(filled).toContain("Ann Owner\\\nOwner\\\nNorthwind Goods LLC");
    expect(label).toBe("Ann Owner\nOwner\nNorthwind Goods LLC");
    expect(signerText("Ann Owner", null)).toBe("Ann Owner");
    expect(signerText(" ", "Owner")).toBeNull();
  });

  test("names every blank it cannot fill", () => {
    const filled = fillPartnerAgreement(template, {
      ...facts,
      stateOfFormation: null,
      entityType: " ",
      privacyUrl: null,
    });

    expect(agreementBlanks(filled)).toEqual([
      "[STATE OF FORMATION]",
      "[ENTITY TYPE]",
      "[PRIVACY URL]",
    ]);
  });

  test("Signet gets it without the signature blanks", () => {
    const cover = coverText(fillPartnerAgreement(template, facts));

    expect(cover).not.toContain("____");
    expect(cover).not.toContain("Signature:");
    expect(cover.endsWith("by talking first.\n")).toBe(true);
    expect(cover).toStartWith("# Northwind Goods Partner Agreement\n\nThis agreement is between");
  });
});

describe("signature blocks", () => {
  test("drop for Signet with or without their Signature label", () => {
    for (const line of [
      "Signature: ______  Date: ______\\",
      "______  Date: ______\\",
    ]) {
      const cover = coverText(
        `# Terms\n\nPaid monthly.\n\n${line}\nJane Doe\nOwner\nNorthwind LLC\n\n${line}\nSam Lee\n`,
      );

      expect(cover).toBe("# Terms\n\nPaid monthly.\n");
    }
  });
});

describe("agreement values", () => {
  test("read the way the welcome email states them", () => {
    const values = agreementValues(facts);

    expect(values["[DISCOUNT]"]).toBe("10%");
    expect(values["[10]"]).toBe("10");
    expect(values["[RATE]"]).toBe("10%");
    expect(values["[MINIMUM]"]).toBe("$25");
    expect(values["[BRAND]"]).toBe("Northwind Goods");
    expect(values["[SHOP]"]).toBe("the Northwind Goods Etsy shop");
  });

  test("without an Etsy shop, the shop is the brand's and there is no link", () => {
    const values = agreementValues({ ...facts, etsyShop: null });

    expect(values["[SHOP]"]).toBe("the Northwind Goods shop");
    expect(values["[LINK]"]).toBeNull();
  });

  test("a link program states its site, the referral link and the months", () => {
    const values = agreementValues({
      ...facts,
      etsyShop: null,
      linkSite: "https://omni.dev",
      recurringMonths: 12,
    });

    expect(values["[SHOP]"]).toBe("omni.dev");
    expect(values["[LINK]"]).toBe("`https://omni.dev/?ref=jane`");
    expect(values["[MONTHS]"]).toBe("12");
  });

  test("an Etsy shop wins over a link site", () => {
    const values = agreementValues({
      ...facts,
      linkSite: "https://omni.dev",
    });

    expect(values["[LINK]"]).toBe("`https://northwindco.etsy.com?coupon=JANE`");
  });

  test("without recurring months, the months blank stays to be named", () => {
    expect(agreementValues(facts)["[MONTHS]"]).toBeNull();
  });

  test("without a legal name, the brand is the program's name", () => {
    const values = agreementValues({ ...facts, companyName: null });

    expect(values["[BRAND]"]).toBe("Northwind partners");
    expect(values["[COMPANY NAME]"]).toBeNull();
  });

  test("a Halo program links to its storefront with the code", () => {
    const values = agreementValues({
      ...facts,
      etsyShop: null,
      haloStoreUrl: "https://aerialbiotechnics.com",
    });

    expect(values["[SHOP]"]).toBe("the Northwind Goods shop");
    expect(values["[LINK]"]).toBe(
      `\`https://aerialbiotechnics.com/?code=${String(facts.code).toLowerCase()}\``,
    );
  });

  test("a Halo program names its shop and storefront, not a link site beside it", () => {
    const values = agreementValues({
      ...facts,
      etsyShop: null,
      haloStoreId: "store-1",
      haloStoreUrl: "https://aerialbiotechnics.com",
      linkSite: "https://omni.dev",
    });

    expect(values["[SHOP]"]).toBe("the Northwind Goods shop");
    expect(values["[LINK]"]).toBe(
      `\`https://aerialbiotechnics.com/?code=${String(facts.code).toLowerCase()}\``,
    );
  });

  test("a partner's levels read from their first rate", () => {
    expect(
      agreementValues({
        ...facts,
        rule: { levels: [{ from: 0, rate: 0.1 }, { from: 1000, rate: 0.15 }] },
      })["[RATE]"],
    ).toBe("10% and up");
  });

  test("money drops cents only when there are none", () => {
    expect(formatWholeMoney(2500, "USD")).toBe("$25");
    expect(formatWholeMoney(1250, "USD")).toBe("$12.50");
  });

  test("a version reads with its date", () => {
    expect(formatTermsVersion(2, "2027-01-05")).toBe("2 (January 5, 2027)");
  });

  test("a markdown link's text is not a blank", () => {
    expect(agreementBlanks("See [FAQ](https://example.com) and [CODE].")).toEqual(
      ["[CODE]"],
    );
  });
});
