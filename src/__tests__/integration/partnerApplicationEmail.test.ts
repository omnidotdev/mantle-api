import { beforeEach, describe, expect, test } from "bun:test";

import { sendApplicationAlerts } from "lib/partners/applicationEmail";
import { submitPartnerApplication } from "lib/partners/applications";
import { confirmInvite, invitePartner } from "lib/partners/invites";
import { setupTestContext } from "test/setup/testContext";

import type { HeraldEmail } from "lib/herald/client";

/** Nothing is really sent; every name and address is a placeholder */
const ORG = "org-partner-application-email";

describe("sendApplicationAlerts", () => {
  const ctx = setupTestContext();
  // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
  const db = () => ctx.db as any;
  let programId: string;
  let sent: HeraldEmail[];

  const run = (
    send = async (_key: string, email: HeraldEmail): Promise<unknown> =>
      sent.push(email),
    sender: { apiKey: string; address: string; name: string } | null = {
      apiKey: "test-key",
      address: "hello@example.com",
      name: "Example",
    },
  ) => sendApplicationAlerts(db(), { send, senderFor: async () => sender });

  const apply = (name: string, email = `${name.toLowerCase()}@example.com`) =>
    submitPartnerApplication(db(), ORG, { name, email });

  beforeEach(async () => {
    sent = [];
    await ctx.pool.query(
      "insert into organization_settings (organization_id, company_name, email, enabled_modules) values ($1, 'Example LLC', 'hello@example.com', '{partners}')",
      [ORG],
    );
    programId = (
      await ctx.pool.query(
        "insert into partner_program (organization_id, name) values ($1, 'Example Partners') returning id",
        [ORG],
      )
    ).rows[0].id;
  });

  test("emails the workspace once, with everyone waiting in one email", async () => {
    await apply("Ann");
    await apply("<b>Bob</b>", "bob@example.com");
    expect(await run()).toBe(1);
    expect(sent[0]).toMatchObject({
      to: "hello@example.com",
      subject: "2 partner applications to review",
    });
    expect(sent[0]!.html).toContain("Ann, applied from your site");
    expect(sent[0]!.html).toContain("&lt;b&gt;Bob");

    // Applying again while they wait is not news
    await apply("Ann");
    expect(await run()).toBe(0);
  });

  test("says when an invited person sent their details, not before", async () => {
    const id = await invitePartner(db(), {
      organizationId: ORG,
      programId,
      name: "Ann",
      email: "ann@example.com",
      payoutMethod: "Zelle",
    });
    expect(await run()).toBe(0);
    await confirmInvite(db(), programId, id, "ann@example.com", {
      name: "Ann Example",
      code: "ANN",
      eligible: true,
      payable: true,
    });
    expect(await run()).toBe(1);
    expect(sent[0]!.text).toContain("Ann Example, accepted your invite");
  });

  test("an applicant told of once is news again after accepting an invite", async () => {
    const id = await apply("Ann");
    await run();
    await invitePartner(db(), {
      organizationId: ORG,
      programId,
      name: "Ann",
      email: "ann@example.com",
      payoutMethod: "Zelle",
    });
    await confirmInvite(db(), programId, id, "ann@example.com", {
      name: "Ann Example",
      code: "ANN",
      eligible: true,
      payable: true,
    });
    expect(await run()).toBe(1);
  });

  test("tries again after a failed send or a missing sender", async () => {
    await apply("Ann");
    expect(await run(undefined, null)).toBe(0);
    expect(
      await run(async () => {
        throw new Error("down");
      }),
    ).toBe(0);
    expect(await run()).toBe(1);
  });

  test("sends nothing with Partners off or once it was reviewed", async () => {
    await apply("Ann");
    await ctx.pool.query(
      "update organization_settings set enabled_modules = '{}'",
    );
    expect(await run()).toBe(0);
    await ctx.pool.query(
      "update organization_settings set enabled_modules = '{partners}'",
    );
    await ctx.pool.query("update partner_application set status = 'declined'");
    expect(await run()).toBe(0);
  });
});
