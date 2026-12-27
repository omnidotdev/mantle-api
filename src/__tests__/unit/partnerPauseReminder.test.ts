import { describe, expect, it } from "bun:test";

import { pauseReminderEmail } from "lib/partners/pauseReminder";

import type { PauseReminderFacts } from "lib/partners/pauseReminder";

const facts: PauseReminderFacts = {
  partnerName: "Jane <Doe>",
  workspaceName: "MatterForge",
  pausedOn: "2026-11-06",
  day: "2026-12-01",
  reason: "Posts without the disclosure",
  heldSales: 1,
};

describe("pauseReminderEmail", () => {
  it("gives the day to decide by on day 25", () => {
    const email = pauseReminderEmail(facts);

    expect(email.subject).toBe("Decide on Jane <Doe>'s pause by Dec 6, 2026");
    expect(email.text).toContain("since Nov 6, 2026, 25 days ago");
    expect(email.text).toContain("so decide by Dec 6, 2026.");
    expect(email.text).toContain("1 sale is held for review while they are paused.");
  });

  it("says when the 30 days have passed, and when nothing is held", () => {
    const email = pauseReminderEmail({ ...facts, day: "2026-12-07", heldSales: 0 });

    expect(email.subject).toBe("Jane <Doe>'s pause is past 30 days");
    expect(email.text).toContain(
      "31 days ago. The partner agreement promises to finish looking into a pause within 30 days, and those 30 days ended on Dec 6, 2026. Decide as soon as you can.",
    );
    expect(email.text).toContain("No sales are held for review yet.");
  });

  it("escapes the html", () => {
    expect(pauseReminderEmail(facts).html).toStartWith(
      "<p>Jane &lt;Doe&gt; has been paused",
    );
  });
});
