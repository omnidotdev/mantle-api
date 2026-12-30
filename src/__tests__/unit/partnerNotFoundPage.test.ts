import { describe, expect, test } from "bun:test";

import { messagePage } from "lib/partners/portalPages";

describe("partner site message page", () => {
  const page = messagePage(
    {
      name: "Example",
      accent: "#123456",
      logo: null,
      email: null,
      privacyUrl: null,
    },
    "We can't find <that> page",
    "It may have moved.",
  );

  test("offers a button back to the dashboard", () => {
    expect(page).toContain(
      '<a class="button" href="/">Back to your dashboard</a>',
    );
  });

  test("escapes the title", () => {
    expect(page).not.toContain("<that>");
  });
});
