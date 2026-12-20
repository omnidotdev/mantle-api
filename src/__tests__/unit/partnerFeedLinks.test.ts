import { describe, expect, test } from "bun:test";

import { listingUrlWithCode } from "lib/partners/feed";

describe("partner feed listing links", () => {
  test("adds the code to the listing and drops Etsy's tracking parameters", () => {
    expect(
      listingUrlWithCode(
        "https://www.etsy.com/listing/1423804501/aries-keychain?utm_source=mantle&utm_medium=api&utm_campaign=api#reviews",
        "1423804501",
        "AUDREY",
      ),
    ).toBe("https://www.etsy.com/listing/1423804501/aries-keychain?coupon=AUDREY");
  });

  test("falls back to the listing id when the stored link is missing or not Etsy's", () => {
    for (const stored of [
      null,
      "",
      "not a url",
      "http://www.etsy.com/listing/1",
      "https://etsy.com.example.test/listing/1",
      "javascript:alert(1)",
    ]) {
      expect(listingUrlWithCode(stored, "1423804501", "AUDREY")).toBe(
        "https://www.etsy.com/listing/1423804501?coupon=AUDREY",
      );
    }
  });

  test("keeps a shop subdomain link, and has no coupon without a code", () => {
    expect(
      listingUrlWithCode(
        "https://matterforgeco.etsy.com/listing/1423804501",
        "1423804501",
        null,
      ),
    ).toBe("https://matterforgeco.etsy.com/listing/1423804501");
  });
});
