import { describe, expect, test } from "bun:test";

import { legalName } from "lib/people/legalName";

describe("legalName", () => {
  test("joins first, middle and last", () => {
    expect(legalName("Audrey", "Lorea", "Thweatt")).toBe(
      "Audrey Lorea Thweatt",
    );
  });

  test("without a middle name it is first and last", () => {
    expect(legalName("Jane", null, "Doe")).toBe("Jane Doe");
    expect(legalName("Jane", undefined, "Doe")).toBe("Jane Doe");
  });

  test("blank parts leave no extra spaces", () => {
    expect(legalName(" Jane ", "  ", " Doe ")).toBe("Jane Doe");
    expect(legalName("Cher", "", "")).toBe("Cher");
    expect(legalName("", null, "")).toBe("");
  });
});
