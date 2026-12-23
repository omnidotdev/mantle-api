import { describe, expect, it } from "bun:test";

import { haloStoreLink } from "lib/partners/haloLink";

describe("haloStoreLink", () => {
  it("opens the storefront's home page with the code lowercased", () => {
    expect(haloStoreLink("https://aerialbiotechnics.com", "MIA")).toBe(
      "https://aerialbiotechnics.com/?code=mia",
    );
    expect(haloStoreLink(" https://Shop.Example.com ", " Mia-10 ")).toBe(
      "https://shop.example.com/?code=mia-10",
    );
  });

  it("is null without a storefront or a code", () => {
    expect(haloStoreLink(null, "MIA")).toBeNull();
    expect(haloStoreLink("https://aerialbiotechnics.com", "")).toBeNull();
    expect(haloStoreLink("not a url", "MIA")).toBeNull();
  });
});
