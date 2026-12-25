import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { referralEmailSha256 } from "@omnidotdev/providers/referral";

import {
  hashCanonicalEmail,
  hashEmail,
  minorToCents,
  paidWithinWindow,
} from "lib/partners/recurring";

describe("minorToCents", () => {
  test("two-decimal currencies are already in cents", () => {
    expect(minorToCents(2900, "USD")).toBe(2900);
    expect(minorToCents(2900, "eur")).toBe(2900);
  });

  test("zero-decimal currencies arrive in whole units", () => {
    expect(minorToCents(500, "JPY")).toBe(50_000);
    expect(minorToCents(10_000, "KRW")).toBe(1_000_000);
  });

  test("three-decimal currencies arrive in thousandths", () => {
    expect(minorToCents(12_340, "KWD")).toBe(1234);
    expect(minorToCents(12_345, "BHD")).toBe(1235);
  });
});

describe("paidWithinWindow", () => {
  const first = "2026-01-15T10:00:00.000Z";

  test("payments before the same day of the month the window ends on earn", () => {
    expect(paidWithinWindow(first, first, 12)).toBe(true);
    expect(paidWithinWindow(first, "2026-12-15T11:00:00.000Z", 12)).toBe(true);
    expect(paidWithinWindow(first, "2027-01-14T23:59:59.000Z", 12)).toBe(true);
  });

  test("a payment on the anniversary day or later does not, whatever its time", () => {
    expect(paidWithinWindow(first, "2027-01-15T09:00:00.000Z", 12)).toBe(false);
    expect(paidWithinWindow(first, "2027-01-15T11:00:00.000Z", 12)).toBe(false);
    expect(paidWithinWindow(first, "2028-01-01T00:00:00.000Z", 12)).toBe(false);
  });

  test("a month past the 31st ends on the last day of a shorter month", () => {
    const jan31 = "2026-01-31T12:00:00.000Z";
    expect(paidWithinWindow(jan31, "2026-02-27T12:00:00.000Z", 1)).toBe(true);
    expect(paidWithinWindow(jan31, "2026-02-28T00:00:00.000Z", 1)).toBe(false);
  });

  test("without recurring months only the first paid invoice earns", () => {
    expect(paidWithinWindow(first, first, null)).toBe(true);
    expect(paidWithinWindow(first, "2026-01-15T10:30:00.000Z", null)).toBe(
      false,
    );
  });

  test("a payment before the first one (delivered late) earns", () => {
    expect(paidWithinWindow(first, "2026-01-10T00:00:00.000Z", 12)).toBe(true);
  });
});

describe("hashEmail", () => {
  test("hashes the trimmed, lowercased address", () => {
    const expected = createHash("sha256")
      .update("jane@example.com")
      .digest("hex");
    expect(hashEmail("  Jane@Example.COM ")).toBe(expected);
  });

  test("matches the identity provider's plain hash", async () => {
    expect(hashEmail(" Jane+Omni@Example.com")).toBe(
      await referralEmailSha256(" Jane+Omni@Example.com"),
    );
  });
});

describe("hashCanonicalEmail", () => {
  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex");

  // The same vectors the shared referral helper is tested with, so Mantle
  // and Gatekeeper hash a canonical address alike
  const VECTORS: [string, string][] = [
    ["  Jane@Example.COM ", "jane@example.com"],
    ["jane+omni@x.com", "jane@x.com"],
    ["Jane+A+B@X.com", "jane@x.com"],
    ["jane.doe+x@x.com", "jane.doe@x.com"],
    ["J.a.n.e+omni@gmail.com", "jane@gmail.com"],
    ["jane.doe@GoogleMail.com", "janedoe@gmail.com"],
    ["  J.ane+Omni@GoogleMail.com ", "jane@gmail.com"],
    ["+tag@x.com", "+tag@x.com"],
    ["...@gmail.com", "...@gmail.com"],
  ];

  test("hashes the canonical address", () => {
    for (const [email, canonical] of VECTORS)
      expect(hashCanonicalEmail(email)).toBe(sha256(canonical));
  });

  test("matches the identity provider's canonical hash", async () => {
    for (const [email] of VECTORS)
      expect(hashCanonicalEmail(email)).toBe(
        await referralEmailSha256(email, { canonical: true }),
      );
  });
});
