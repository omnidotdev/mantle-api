import { beforeEach, describe, expect, test } from "bun:test";

import { guideEmail, sendDueGuides } from "lib/partners/guideEmail";
import { recordCompleted } from "lib/partners/onboardingState";
import { setupTestContext } from "test/setup/testContext";

import type { HeraldEmail } from "lib/herald/client";

/**
 * The partner guide, emailed once an agreement is signed by both sides.
 * Nothing is really sent; every address is a placeholder
 */

const ORG = "org-partner-guide-email";
const DOC = "31111111-2222-4333-8444-555555555555";

describe("sendDueGuides", () => {
  const ctx = setupTestContext();
  // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
  const db = () => ctx.db as any;
  let partnerId: string;
  let sent: HeraldEmail[];

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const today = async () =>
    (await ctx.pool.query("select current_date::text as day")).rows[0].day;

  const sign = async () =>
    recordCompleted(db(), ORG, DOC, await today(), undefined);

  const dueOn = async () =>
    (
      await ctx.pool.query(
        "select guide_due_on::text as due from partner where id = $1",
        [partnerId],
      )
    ).rows[0].due;

  const run = (
    send = async (_key: string, email: HeraldEmail): Promise<unknown> =>
      sent.push(email),
    sender: { apiKey: string; address: string; name: string } | null = {
      apiKey: "test-key",
      address: "partners@example.com",
      name: "MatterForge",
    },
  ) => sendDueGuides(db(), { send, senderFor: async () => sender });

  beforeEach(async () => {
    sent = [];
    await ctx.pool.query(
      "insert into organization_settings (organization_id, company_name, email, enabled_modules) values ($1, 'MatterForge LLC', 'hello@example.com', '{partners}')",
      [ORG],
    );
    const programId = await one(
      "insert into partner_program (organization_id, name, link_site) values ($1, 'Creators', 'https://example.com') returning id",
      [ORG],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Jane', 'Doe', $2) returning id",
      [ORG, ["jane@example.com"]],
    );
    partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, status, started_on, onboarding_document_id) values ($1, $2, $3, 'approved', '2026-10-01', $4) returning id",
      [ORG, programId, personId, DOC],
    );
    await one(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE') returning id",
      [ORG, partnerId],
    );
  });

  test("a signed partner is emailed their guide as a PDF, once", async () => {
    expect(await run()).toBe(0);

    await sign();
    expect(await run()).toBe(1);

    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email).toMatchObject({
      to: "jane@example.com",
      from: '"MatterForge" <partners@example.com>',
      replyTo: "partners@example.com",
      subject: "Your MatterForge partner guide",
    });
    expect(email!.text).toContain("Hi Jane,");
    expect(email!.attachments).toHaveLength(1);
    const [file] = email!.attachments!;
    expect(file!.filename).toMatch(/^matterforge-partner-guide-jane-doe-.*\.pdf$/);
    expect(
      Buffer.from(file!.content, "base64").subarray(0, 5).toString(),
    ).toBe("%PDF-");

    // Neither another check nor a retried event sends it again
    expect(await run()).toBe(0);
    await sign();
    expect(await dueOn()).toBeNull();
    expect(await run()).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("two checks at once send one email", async () => {
    await sign();
    const counts = await Promise.all([run(), run()]);

    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(sent).toHaveLength(1);
  });

  test("a partner who signed before guides were emailed gets none", async () => {
    await ctx.pool.query(
      "update partner set agreement_signed_on = current_date where id = $1",
      [partnerId],
    );
    await sign();

    expect(await run()).toBe(0);
  });

  test("a failed send is tried again", async () => {
    await sign();
    expect(
      await run(async () => {
        throw new Error("Herald is down");
      }),
    ).toBe(0);
    expect(await dueOn()).toBe(await today());

    expect(await run()).toBe(1);
  });

  test("waits without a sender, a code, or an approved partner", async () => {
    await sign();
    expect(await run(undefined, null)).toBe(0);

    await ctx.pool.query("update partner set status = 'removed' where id = $1", [
      partnerId,
    ]);
    expect(await run()).toBe(0);
    await ctx.pool.query(
      "update partner set status = 'approved' where id = $1",
      [partnerId],
    );

    await ctx.pool.query(
      "update referral_code set active = false where partner_id = $1",
      [partnerId],
    );
    expect(await run()).toBe(0);
    await ctx.pool.query(
      "update referral_code set active = true where partner_id = $1",
      [partnerId],
    );

    expect(await run()).toBe(1);
  });

  test("a guide that could not go out for 30 days is not sent late", async () => {
    await sign();
    await ctx.pool.query(
      "update partner set guide_due_on = current_date - 30 where id = $1",
      [partnerId],
    );

    expect(await run()).toBe(0);
  });
});

describe("guideEmail", () => {
  const facts = {
    brand: "MatterForge",
    partnerName: "Jane",
    isLink: false,
    dashboardUrl: "https://partners.example.com",
  };

  test("links the dashboard, and leaves it out when there is none", () => {
    expect(guideEmail(facts).html).toContain(
      '<a href="https://partners.example.com">',
    );
    expect(guideEmail({ ...facts, dashboardUrl: null }).text).not.toContain(
      "dashboard",
    );
  });

  test("names a link only for programs without a code, and escapes names", () => {
    expect(guideEmail({ ...facts, isLink: true }).text).not.toContain(
      "your code",
    );
    expect(guideEmail({ ...facts, partnerName: "<b>" }).html).toContain(
      "&lt;b&gt;",
    );
  });
});
