import { describe, expect, test } from "bun:test";

import { checkReplies } from "lib/emailCampaigns/replies";
import { setupTestContext } from "test/setup/testContext";

import type { FetchReplies } from "lib/emailCampaigns/replies";

const ORG = "org-replies";

describe("reply tracking", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const connectMailbox = () =>
    ctx.pool.query(
      `insert into channel_connection (organization_id, provider, credentials)
       values ($1, 'imap', '{"host":"imap.test","port":993,"username":"press@test","password":"pw"}')`,
      [ORG],
    );

  /** A sent campaign with two recipients, sent at a fixed time */
  const seed = async () => {
    const campaign = await one(
      "insert into email_campaign (organization_id, name, from_address, subject, status) values ($1, 'Launch', 'a@b.test', 'Hi', 'sent') returning id",
      [ORG],
    );
    const sentAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
    for (const email of ["ada@wapo.test", "grace@nyt.test"]) {
      await ctx.pool.query(
        "insert into email_recipient (campaign_id, email, status, sent_at) values ($1, $2, 'delivered', $3)",
        [campaign, email, sentAt],
      );
    }
    return { campaign, sentAt: Date.parse(sentAt) };
  };

  const replied = async () =>
    (
      await ctx.pool.query(
        "select email, replied_at from email_recipient where replied_at is not null order by email",
      )
    ).rows.map((row) => row.email);

  test("marks a recipient who wrote back after the send", async () => {
    await connectMailbox();
    const { sentAt } = await seed();
    const fetchReplies: FetchReplies = async () =>
      new Map([
        // a message from before the send is not a reply
        ["grace@nyt.test", [new Date(sentAt - 3_600_000)]],
        ["ada@wapo.test", [new Date(sentAt + 3_600_000)]],
      ]);

    expect(await checkReplies(ctx.db as never, ORG, { fetchReplies })).toBe(1);
    expect(await replied()).toEqual(["ada@wapo.test"]);

    // A second pass marks nobody new
    expect(await checkReplies(ctx.db as never, ORG, { fetchReplies })).toBe(0);
  });

  test("does nothing without a connected mailbox", async () => {
    await seed();
    let called = false;
    const fetchReplies: FetchReplies = async () => {
      called = true;
      return new Map();
    };

    expect(await checkReplies(ctx.db as never, ORG, { fetchReplies })).toBe(0);
    expect(called).toBe(false);
  });
});
