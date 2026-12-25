import { describe, expect, test } from "bun:test";

import {
  etsyCouponLink,
  linkCodeRefusal,
  linkProgramMonthsRefusal,
  linkSiteHost,
  partnerLink,
  sharesReferralLink,
  siteReferralLink,
} from "lib/partners/links";

describe("partner links", () => {
  test("an Etsy link keeps the code as created", () => {
    expect(etsyCouponLink("MatterForgeCo", "AUDREY")).toBe(
      "https://matterforgeco.etsy.com?coupon=AUDREY",
    );
  });

  test("a site link points home with the code lowercased as ref", () => {
    expect(siteReferralLink("https://omni.dev", "JANE")).toBe(
      "https://omni.dev/?ref=jane",
    );
  });

  test("no link without a site, shop or code", () => {
    expect(siteReferralLink(null, "JANE")).toBeNull();
    expect(siteReferralLink("https://omni.dev", " ")).toBeNull();
    expect(etsyCouponLink("", "JANE")).toBeNull();
    expect(partnerLink({}, "JANE")).toBeNull();
  });

  test("the Etsy shop wins when a program has both", () => {
    expect(
      partnerLink({ etsyShop: "shop", linkSite: "https://omni.dev" }, "JANE"),
    ).toBe("https://shop.etsy.com?coupon=JANE");
    expect(partnerLink({ linkSite: "https://omni.dev" }, "JANE")).toBe(
      "https://omni.dev/?ref=jane",
    );
  });

  test("a Halo store's program links to its storefront, even with a link site", () => {
    const halo = {
      haloStoreId: "store-1",
      haloStoreUrl: "https://aerialbiotechnics.com",
      linkSite: "https://omni.dev",
    };
    expect(partnerLink(halo, "MIA")).toBe(
      "https://aerialbiotechnics.com/?code=mia",
    );
    expect(partnerLink({ ...halo, haloStoreUrl: null }, "MIA")).toBeNull();
    expect(partnerLink({ ...halo, etsyShop: "shop" }, "MIA")).toBe(
      "https://shop.etsy.com?coupon=MIA",
    );

    // A storefront without a store yet is the fallback when no link site is set
    expect(
      partnerLink({ haloStoreUrl: "https://aerialbiotechnics.com" }, "MIA"),
    ).toBe("https://aerialbiotechnics.com/?code=mia");
  });

  test("the site's host reads without the scheme", () => {
    expect(linkSiteHost("https://omni.dev")).toBe("omni.dev");
    expect(linkSiteHost("not a url")).toBeNull();
    expect(linkSiteHost(null)).toBeNull();
  });

  test("a referral link carries codes of 2 or more characters only", () => {
    const site = { linkSite: "https://omni.dev" };
    expect(sharesReferralLink(site)).toBe(true);
    expect(linkCodeRefusal(site, "J")).toContain("too short");
    expect(linkCodeRefusal(site, "JA")).toBeNull();

    // An Etsy shop's coupon link, or no link at all, takes any code
    expect(sharesReferralLink({ ...site, etsyShop: "matterforgeco" })).toBe(false);
    expect(linkCodeRefusal({ ...site, etsyShop: "matterforgeco" }, "J")).toBeNull();
    expect(linkCodeRefusal({}, "J")).toBeNull();
  });

  test("a Halo store's codes live in Halo, so a link site beside it shares no referral link", () => {
    const halo = { haloStoreId: "store-1", linkSite: "https://omni.dev" };
    expect(sharesReferralLink(halo)).toBe(false);
    expect(linkCodeRefusal(halo, "J")).toBeNull();
    expect(sharesReferralLink({ ...halo, haloStoreId: " " })).toBe(true);
  });

  test("a program whose partners share a link needs recurring months", () => {
    const site = { linkSite: "https://omni.dev" };
    expect(linkProgramMonthsRefusal(site)).toBe(
      "A program whose partners share a link needs Recurring months: how many months a referred customer earns commission",
    );
    expect(linkProgramMonthsRefusal({ ...site, recurringMonths: null })).not.toBeNull();
    expect(linkProgramMonthsRefusal({ ...site, recurringMonths: 0 })).not.toBeNull();
    expect(linkProgramMonthsRefusal({ ...site, recurringMonths: 12 })).toBeNull();

    // A code program states no months
    expect(linkProgramMonthsRefusal({ ...site, etsyShop: "matterforgeco" })).toBeNull();
    expect(linkProgramMonthsRefusal({ ...site, haloStoreId: "store-1" })).toBeNull();
    expect(linkProgramMonthsRefusal({})).toBeNull();
  });
});
