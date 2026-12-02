import { describe, expect, test } from "bun:test";

import { isAutomaticMessage } from "lib/emailCampaigns/replies";

describe("isAutomaticMessage", () => {
  test("flags out-of-office and autoresponder mail", () => {
    // Exchange out-of-office notice
    expect(isAutomaticMessage("auto-submitted: auto-generated\r\n\r\n")).toBe(
      true,
    );
    // Gmail vacation responder
    expect(
      isAutomaticMessage(
        "X-Autoreply: yes\r\nAuto-Submitted: auto-replied\r\n\r\n",
      ),
    ).toBe(true);
    expect(isAutomaticMessage("Precedence: bulk\r\n")).toBe(true);
    expect(isAutomaticMessage("X-Autorespond: yes\r\n")).toBe(true);
  });

  test("keeps mail a person wrote", () => {
    expect(isAutomaticMessage("")).toBe(false);
    expect(isAutomaticMessage("Auto-Submitted: no\r\n\r\n")).toBe(false);
    expect(isAutomaticMessage("Precedence: first-class\r\n")).toBe(false);
  });

  test("reads folded header values", () => {
    expect(isAutomaticMessage("Auto-Submitted:\r\n auto-replied\r\n")).toBe(
      true,
    );
  });
});
