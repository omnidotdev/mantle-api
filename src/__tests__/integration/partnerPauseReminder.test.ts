import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { setModule } from "lib/modules";
import { importEtsyOrders } from "lib/partners/ledger";
import { applyPartnerLifecycle } from "lib/partners/lifecycle";
import { sendPauseReminders } from "lib/partners/pauseReminder";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { HeraldEmail } from "lib/herald/client";

/**
 * The owner's reminder when a partner's pause reaches 25 days, so it is
 * decided within the 30 days the partner agreement promises: once per pause,
 * from and to the workspace email
 */

const HERALD = "https://api.herald.omni.dev";
const ORG = "org-pause-reminder";

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

/** A Herald with these verified domains */
const mockHerald = (domains = ["matterforge.test"]) =>
  mswServer.use(
    http.post(`${HERALD}/graphql`, () =>
      HttpResponse.json({
        data: {
          sendingDomains: {
            nodes: domains.map((domain) => ({ domain, verified: true })),
          },
        },
      }),
    ),
  );

const capture = () => {
  const sent: HeraldEmail[] = [];
  const send = async (_apiKey: string, email: HeraldEmail) => {
    sent.push(email);
  };
  return { sent, send };
};

describe("pause reminder", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** Partners on, a Herald connection, the workspace's email, and Jane (JANE10) paused on 2026-11-06 */
  const seed = async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await ctx.pool.query(
      "update organization_settings set email = 'hello@matterforge.test', company_name = 'MatterForge LLC' where organization_id = $1",
      [ORG],
    );
    await ctx.pool.query(
      `insert into channel_connection (organization_id, provider, status, credentials)
       values ($1, 'herald', 'active', $2)`,
      [ORG, JSON.stringify({ apiKey: "hk_partners" })],
    );
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.15)",
      [ORG, programId],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name) values ($1, 'Jane', 'Doe') returning id",
      [ORG],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, agreement_signed_on, status, paused_on, pause_reason) values ($1, $2, $3, '2026-10-01', '2026-10-01', 'paused', '2026-11-06', 'Posts without the disclosure') returning id",
      [ORG, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10')",
      [ORG, partnerId],
    );
    return { programId, partnerId };
  };

  const sentAt = async (partnerId: string) =>
    (
      await ctx.pool.query<{ pause_reminder_sent_at: string | null }>(
        "select pause_reminder_sent_at from partner where id = $1",
        [partnerId],
      )
    ).rows[0]!.pause_reminder_sent_at;

  test("goes to the workspace once, on day 25 of the pause, with the sales held", async () => {
    mockHerald();
    const { programId } = await seed();
    await importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [
        [
          HEADER,
          "11/10/26,1001,buyer-77,JANE10,USD,100.00,0.00,100.00,",
          "11/12/26,1002,buyer-78,JANE10,USD,100.00,0.00,100.00,",
        ].join("\n"),
      ],
      dryRun: false,
    });
    const { sent, send } = capture();

    // Day 24: not yet
    expect(await sendPauseReminders(ctx.db, ORG, "2026-11-30", send)).toBe(0);

    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-01", send)).toBe(1);
    expect(sent[0]).toEqual({
      to: "hello@matterforge.test",
      from: '"MatterForge" <hello@matterforge.test>',
      subject: "Decide on Jane Doe's pause by Dec 6, 2026",
      text: [
        "Jane Doe has been paused in your partner program since Nov 6, 2026, 25 days ago. The partner agreement promises to finish looking into a pause within 30 days, so decide by Dec 6, 2026.",
        "Reason given: Posts without the disclosure",
        "2 sales are held for review while they are paused.",
        "Open the partner in Mantle to resume or remove them, and count or exclude their held sales. Tell the partner what you decided.",
        "This reminder is sent once per pause for MatterForge.",
      ].join("\n\n"),
      html: expect.stringContaining(
        "<p>Reason given: Posts without the disclosure</p>",
      ),
    });

    // Once per pause
    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-02", send)).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("a new pause gets its own reminder once the last one ended", async () => {
    mockHerald();
    const { partnerId } = await seed();
    const { sent, send } = capture();
    const query = (text: string, values: unknown[]) =>
      ctx.pool.query(text, values);

    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-01", send)).toBe(1);
    expect(await sentAt(partnerId)).not.toBeNull();

    // Resumed: the pause and its reminder are cleared
    await ctx.pool.query("update partner set status = 'approved' where id = $1", [
      partnerId,
    ]);
    await applyPartnerLifecycle(query, partnerId, "2026-12-03");
    expect(await sentAt(partnerId)).toBeNull();

    // Paused again
    await ctx.pool.query(
      "update partner set status = 'paused', pause_reason = 'Checking orders' where id = $1",
      [partnerId],
    );
    await applyPartnerLifecycle(query, partnerId, "2026-12-10");
    expect(await sendPauseReminders(ctx.db, ORG, "2027-01-03", send)).toBe(0);
    expect(await sendPauseReminders(ctx.db, ORG, "2027-01-04", send)).toBe(1);
    expect(sent[1]!.subject).toBe("Decide on Jane Doe's pause by Jan 9, 2027");
  });

  test("is retried after a failed send", async () => {
    mockHerald();
    const { partnerId } = await seed();
    const { sent, send } = capture();
    const failing = async () => {
      throw new Error("Herald is down");
    };

    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-01", failing)).toBe(0);
    expect(await sentAt(partnerId)).toBeNull();

    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-02", send)).toBe(1);
    expect(sent[0]!.text).toContain("26 days ago");
  });

  test("waits for a verified workspace email, then says when the 30 days have passed", async () => {
    mockHerald(["other.test"]);
    const { partnerId } = await seed();
    const { sent, send } = capture();

    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-01", send)).toBe(0);
    expect(await sentAt(partnerId)).toBeNull();

    mockHerald();
    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-07", send)).toBe(1);
    expect(sent[0]!.subject).toBe("Jane Doe's pause is past 30 days");
    expect(sent[0]!.text).toStartWith(
      "Jane Doe has been paused in your partner program since Nov 6, 2026, 31 days ago. The partner agreement promises to finish looking into a pause within 30 days, and those 30 days ended on Dec 6, 2026. Decide as soon as you can.",
    );
  });

  test("leaves partners who are not paused alone", async () => {
    mockHerald();
    const { partnerId } = await seed();
    await ctx.pool.query(
      "update partner set status = 'approved', paused_on = null, pause_reason = null where id = $1",
      [partnerId],
    );
    const { sent, send } = capture();

    expect(await sendPauseReminders(ctx.db, ORG, "2026-12-01", send)).toBe(0);
    expect(sent).toHaveLength(0);
  });
});
