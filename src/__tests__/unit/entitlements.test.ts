import { describe, expect, test } from "bun:test";

import { entitlementsToLimits } from "lib/entitlements";

import type { EntitlementValue } from "@omnidotdev/providers/billing";

const response = (values: Record<string, EntitlementValue>) => ({
  billingAccountId: "ba",
  entityType: "organization",
  entityId: "org",
  entitlementVersion: 1,
  entitlements: Object.entries(values).map(([featureKey, value], i) => ({
    id: String(i),
    productId: "mantle",
    featureKey,
    value,
    source: "subscription",
    validFrom: "2026-01-01T00:00:00Z",
    validUntil: null,
  })),
});

describe("entitlementsToLimits", () => {
  test("reads limits Aether returns, plain or app-prefixed", () => {
    const { tier, limits } = entitlementsToLimits(
      response({ tier: "free", max_contacts: "10", "mantle:max_invoices_per_month": "3" }),
    );
    expect(tier).toBe("free");
    expect(limits.max_contacts).toBe(10);
    expect(limits.max_invoices_per_month).toBe(3);
  });

  test("a missing or unparseable limit falls back to the tier default", () => {
    const { limits } = entitlementsToLimits(
      response({ tier: "free", max_contacts: "lots" }),
    );
    expect(limits.max_contacts).toBe(100);
    expect(limits.max_invoices_per_month).toBe(10);
  });

  test("paid tiers default to unlimited contacts and invoices", () => {
    for (const tier of ["pro", "team"]) {
      const { limits } = entitlementsToLimits(response({ tier }));
      expect(limits.max_contacts).toBe(-1);
      expect(limits.max_invoices_per_month).toBe(-1);
    }
  });

  test("\"unlimited\" and -1 both mean no limit", () => {
    const { limits } = entitlementsToLimits(
      response({ tier: "free", max_contacts: "unlimited", max_invoices_per_month: "-1" }),
    );
    expect(limits.max_contacts).toBe(-1);
    expect(limits.max_invoices_per_month).toBe(-1);
  });

  test("reads limits sent as JSON numbers, as Aether sends them", () => {
    const { limits } = entitlementsToLimits(
      response({ tier: "pro", max_contacts: 500, max_invoices_per_month: -1 }),
    );
    expect(limits.max_contacts).toBe(500);
    expect(limits.max_invoices_per_month).toBe(-1);
  });

  test("an explicit numeric 0 is enforced as 0, not the tier default", () => {
    const { limits } = entitlementsToLimits(
      response({ tier: "free", max_contacts: 0, max_invoices_per_month: "0" }),
    );
    expect(limits.max_contacts).toBe(0);
    expect(limits.max_invoices_per_month).toBe(0);
  });

  test("boolean, null and blank limits fall back to the tier default", () => {
    const { limits } = entitlementsToLimits(
      response({ tier: "free", max_contacts: true, max_invoices_per_month: null }),
    );
    expect(limits.max_contacts).toBe(100);
    expect(limits.max_invoices_per_month).toBe(10);
    expect(
      entitlementsToLimits(response({ tier: "free", max_contacts: "" })).limits
        .max_contacts,
    ).toBe(100);
  });

  test("a non-string tier means the free tier", () => {
    for (const tier of [1, true, null]) {
      const result = entitlementsToLimits(response({ tier }));
      expect(result.tier).toBe("free");
      expect(result.limits.max_contacts).toBe(100);
    }
  });

  test("no tier means the free tier", () => {
    const { tier, limits } = entitlementsToLimits(response({}));
    expect(tier).toBe("free");
    expect(limits.max_contacts).toBe(100);
  });
});
