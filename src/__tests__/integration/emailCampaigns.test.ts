import { createHmac } from "node:crypto";

import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { hashApiKey, verifyApiKey } from "lib/apiKeys";
import { API_PUBLIC_URL } from "lib/config/env.config";
import { linkHeraldContacts } from "lib/emailCampaigns/heraldContacts";
import { createHeraldWebhook } from "lib/emailCampaigns/heraldWebhook";
import { sendDueCampaigns } from "lib/emailCampaigns/scheduler";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

const HERALD = "https://api.herald.omni.dev";
const ORG = "org-campaigns";
const OTHER_ORG = "org-campaigns-other";
const owner = { id: "user-ec-owner", name: "Owner" };
const member = { id: "user-ec-member", name: "Member" };
const SECRET = "whsec-test";
const PEPPER = process.env.API_KEY_PEPPER ?? "";

/** What Herald was sent to read Mantle people with */
interface Link {
  authorization: string | null;
  body: { apiUrl: string; apiKey: string };
}

interface Sent {
  to: string;
  from: string;
  variables: Record<string, string>;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
}

/** Herald's Mantle link answers with this status from now on */
const failHeraldLink = (status = 500) =>
  mswServer.use(
    http.put(`${HERALD}/integrations/mantle`, () =>
      HttpResponse.json({ error: "down" }, { status }),
    ),
  );

/**
 * Mock Herald: verified domains, webhook creation, batch sends, and the
 * Mantle link (recorded in `links`)
 */
const mockHerald = (
  sent: Sent[] = [],
  domains = ["topcrush.app"],
  links: Link[] = [],
) => {
  let next = 0;
  mswServer.use(
    http.put(`${HERALD}/integrations/mantle`, async ({ request }) => {
      links.push({
        authorization: request.headers.get("authorization"),
        body: (await request.json()) as Link["body"],
      });
      return HttpResponse.json({ connected: true });
    }),
    http.post(`${HERALD}/graphql`, async ({ request }) => {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables?: { url?: string };
      };
      if (query.includes("sendingDomains")) {
        return HttpResponse.json({
          data: {
            sendingDomains: {
              nodes: domains.map((domain) => ({ domain, verified: true })),
            },
          },
        });
      }
      // Herald accepts only its own message event names
      const allowed = ["delivered", "bounced", "complained", "opened", "clicked"];
      const requested = /eventTypes: \[([^\]]*)\]/.exec(query)?.[1] ?? "";
      const unknown = [...requested.matchAll(/"([^"]+)"/g)]
        .map((m) => m[1])
        .filter((type) => !allowed.includes(type ?? ""));
      if (unknown.length > 0 || !variables?.url?.startsWith("https://")) {
        return HttpResponse.json({ errors: [{ message: "bad input" }] });
      }
      return HttpResponse.json({
        data: { createWebhook: { webhookId: "wh-1", secret: SECRET } },
      });
    }),
    http.post(`${HERALD}/messages/batch`, async ({ request }) => {
      const { messages } = (await request.json()) as { messages: Sent[] };
      sent.push(...messages);
      return HttpResponse.json({
        results: messages.map((message, index) =>
          message.to.startsWith("bad")
            ? { index, ok: false, code: "invalid_recipient", error: "Bad address" }
            : { index, ok: true, id: `msg-${++next}`, status: "queued" },
        ),
      });
    }),
  );
  return sent;
};

describe("email campaigns", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG], ["owner"]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const connect = (as = asOwner) =>
    as().execute<{ connectHerald: { connected: boolean; domains: string[] } }>(
      `mutation ($input: ConnectHeraldInput!) {
        connectHerald(input: $input) { connected domains }
      }`,
      { input: { organizationId: ORG, apiKey: "hk_test" } },
    );

  /** A draft campaign with three contacts: one at a company, one without email */
  const seed = async (org = ORG) => {
    const company = await one(
      "insert into company (organization_id, name) values ($1, 'The Washington Post') returning id",
      [org],
    );
    const ada = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Ada', 'Lovelace', '{ada@wapo.test}') returning id",
      [org],
    );
    await one(
      "insert into company_member (company_id, person_id, is_primary) values ($1, $2, true) returning id",
      [company, ada],
    );
    const bad = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Bad', 'Address', '{bad@x.test}') returning id",
      [org],
    );
    const noEmail = await one(
      "insert into person (organization_id, first_name, last_name) values ($1, 'No', 'Email') returning id",
      [org],
    );
    const campaign = await one(
      `insert into email_campaign (organization_id, name, from_address, subject, html)
       values ($1, 'Launch', 'TopCrush Press <press@topcrush.app>', 'Pitch', '<p>Hi {{firstName}}, {{agency}}</p>') returning id`,
      [org],
    );
    return { campaign, people: [ada, bad, noEmail] };
  };

  const addRecipients = (campaignId: string, personIds: string[]) =>
    asMember().execute<{
      addEmailCampaignRecipients: { added: number; skipped: number };
    }>(
      `mutation ($input: AddEmailCampaignRecipientsInput!) {
        addEmailCampaignRecipients(input: $input) { added skipped }
      }`,
      { input: { campaignId, personIds } },
    );

  const send = (campaignId: string, testEmail?: string, sendAt?: string) =>
    asMember().execute<{
      sendEmailCampaign: {
        sent: number;
        failed: number;
        scheduledAt: string | null;
      };
    }>(
      `mutation ($input: SendEmailCampaignInput!) {
        sendEmailCampaign(input: $input) { sent failed scheduledAt }
      }`,
      { input: { campaignId, testEmail, sendAt } },
    );

  const status = async (campaignId: string) =>
    (
      await ctx.pool.query(
        "select status, scheduled_at from email_campaign where id = $1",
        [campaignId],
      )
    ).rows[0];

  test("only owners and admins connect Herald", async () => {
    mockHerald();
    expect((await connect(asMember)).errors?.[0]?.message).toContain(
      "owners and admins",
    );

    const result = await connect();
    expect(result.errors).toBeUndefined();
    expect(result.data?.connectHerald).toEqual({
      connected: true,
      domains: ["topcrush.app"],
    });

    const stored = await ctx.pool.query(
      "select credentials from channel_connection where organization_id = $1 and provider = 'herald'",
      [ORG],
    );
    expect(stored.rows[0].credentials).toEqual({
      apiKey: "hk_test",
      webhookId: "wh-1",
      webhookSecret: SECRET,
      mantleKeyId: expect.any(String),
    });
  });

  test("adds contacts with their first name and company, skipping those without email", async () => {
    mockHerald();
    const { campaign, people } = await seed();

    const result = await addRecipients(campaign, people);
    expect(result.errors).toBeUndefined();
    expect(result.data?.addEmailCampaignRecipients).toEqual({
      added: 2,
      skipped: 1,
    });

    const rows = await ctx.pool.query(
      "select email, variables from email_recipient where campaign_id = $1 order by email",
      [campaign],
    );
    expect(rows.rows[0]).toMatchObject({
      email: "ada@wapo.test",
      variables: { firstName: "Ada", agency: "The Washington Post" },
    });

    // Adding the same people again adds nobody
    expect(
      (await addRecipients(campaign, people)).data?.addEmailCampaignRecipients
        .added,
    ).toBe(0);
  });

  test("a test send goes only to the test address and records nothing", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);

    expect((await send(campaign, "brian@topcrush.app")).errors).toBeUndefined();
    expect(sent.map((m) => m.to)).toEqual(["brian@topcrush.app"]);
    // Tests are previews, never deduplicated against the real send
    expect(sent[0]?.idempotencyKey).toBeUndefined();
    expect(sent[0]?.variables.firstName).toBe("Ada");

    const statuses = await ctx.pool.query(
      "select status from email_recipient where campaign_id = $1",
      [campaign],
    );
    expect(statuses.rows.every((r) => r.status === "pending")).toBe(true);
  });

  test("sends once, recording each message or its refusal", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);

    const result = await send(campaign);
    expect(result.errors).toBeUndefined();
    expect(result.data?.sendEmailCampaign).toEqual({
      sent: 1,
      failed: 1,
      scheduledAt: null,
    });
    expect(sent).toHaveLength(2);

    const rows = await ctx.pool.query(
      "select email, status, herald_message_id, error from email_recipient where campaign_id = $1 order by email",
      [campaign],
    );
    expect(rows.rows[0]).toMatchObject({
      email: "ada@wapo.test",
      status: "queued",
      herald_message_id: "msg-1",
    });
    expect(rows.rows[1]).toMatchObject({ status: "failed" });

    // Each real send carries a per-recipient key, so a retry can never email
    // the same person twice
    const keys = sent.map((m) => m.idempotencyKey);
    expect(keys.every((k) => k?.startsWith("mantle-campaign-recipient-"))).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);

    const status = await ctx.pool.query(
      "select status, sent_at from email_campaign where id = $1",
      [campaign],
    );
    expect(status.rows[0].status).toBe("sent");

    // A second send is refused
    expect((await send(campaign)).errors?.[0]?.message).toContain(
      "already sent",
    );
    expect(sent).toHaveLength(2);
  });

  test("schedules a campaign and sends it once its time comes", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);

    const later = new Date(Date.now() + 3_600_000).toISOString();
    const result = await send(campaign, undefined, later);
    expect(result.errors).toBeUndefined();
    expect(result.data?.sendEmailCampaign.scheduledAt).toBe(later);
    expect((await status(campaign)).status).toBe("scheduled");
    expect(sent).toHaveLength(0);

    // Not due yet: the scheduler leaves it alone
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await sendDueCampaigns(ctx.db as any);
    expect(sent).toHaveLength(0);

    // Due: the scheduler sends it once
    await ctx.pool.query(
      "update email_campaign set scheduled_at = now() - interval '1 minute' where id = $1",
      [campaign],
    );
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await sendDueCampaigns(ctx.db as any);
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await sendDueCampaigns(ctx.db as any);
    expect(sent).toHaveLength(2);
    expect((await status(campaign)).status).toBe("sent");
  });

  test("finishes a scheduled send that stopped midway, without resending", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);
    await send(campaign, undefined, new Date(Date.now() + 3_600_000).toISOString());

    // The server stopped mid-send: claimed, one recipient already handed off
    await ctx.pool.query(
      "update email_campaign set status = 'sending', scheduled_at = now() - interval '20 minutes', updated_at = now() - interval '15 minutes' where id = $1",
      [campaign],
    );
    await ctx.pool.query(
      "update email_recipient set status = 'queued', herald_message_id = 'msg-earlier', sent_at = now() where campaign_id = $1 and email = 'ada@wapo.test'",
      [campaign],
    );

    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await sendDueCampaigns(ctx.db as any);
    expect(sent.map((m) => m.to)).toEqual(["bad@x.test"]);
    expect((await status(campaign)).status).toBe("sent");
  });

  test("leaves a send in progress alone", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);
    await ctx.pool.query(
      "update email_campaign set status = 'sending', scheduled_at = now() - interval '1 minute', updated_at = now() where id = $1",
      [campaign],
    );
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await sendDueCampaigns(ctx.db as any);
    expect(sent).toHaveLength(0);
  });

  test("cancels a scheduled campaign back to draft", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);
    await send(campaign, undefined, new Date(Date.now() + 3_600_000).toISOString());

    const cancel = await asMember().execute<{ cancelScheduledEmailCampaign: boolean }>(
      `mutation ($id: UUID!) { cancelScheduledEmailCampaign(campaignId: $id) }`,
      { id: campaign },
    );
    expect(cancel.errors).toBeUndefined();
    expect(await status(campaign)).toMatchObject({ status: "draft", scheduled_at: null });

    await ctx.pool.query(
      "update email_campaign set scheduled_at = now() - interval '1 minute' where id = $1",
      [campaign],
    );
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    await sendDueCampaigns(ctx.db as any);
    expect(sent).toHaveLength(0);
  });

  test("a time in the past sends right away", async () => {
    const sent = mockHerald();
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);

    const result = await send(campaign, undefined, new Date(Date.now() - 60_000).toISOString());
    expect(result.data?.sendEmailCampaign).toMatchObject({ sent: 1, scheduledAt: null });
    expect(sent).toHaveLength(2);
  });

  test("refuses a from address outside the verified domains", async () => {
    mockHerald([], ["send.topcrush.app"]);
    await connect();
    const { campaign, people } = await seed();
    await addRecipients(campaign, people);

    expect((await send(campaign)).errors?.[0]?.message).toContain(
      "verified domain",
    );
  });

  describe("Mantle contacts in Herald", () => {
    const admin = { id: "user-ec-admin", name: "Admin" };
    const asAdmin = () => ctx.graphqlAs(admin, [ORG], ["admin"]);

    const STATUS = "connected domains replyTracking contactsLinked";

    const connectAs = (apiKey = "hk_test") =>
      asOwner().execute<{ connectHerald: { contactsLinked: boolean } }>(
        `mutation ($input: ConnectHeraldInput!) {
          connectHerald(input: $input) { ${STATUS} }
        }`,
        { input: { organizationId: ORG, apiKey } },
      );

    const relink = (as = asOwner) =>
      as().execute<{
        linkHeraldContacts: { connected: boolean; contactsLinked: boolean };
      }>(
        `mutation ($org: String!) { linkHeraldContacts(organizationId: $org) { ${STATUS} } }`,
        { org: ORG },
      );

    const sendingStatus = async () =>
      (
        await asMember().execute<{
          emailSending: { connected: boolean; contactsLinked: boolean };
        }>(`query ($org: String!) { emailSending(organizationId: $org) { ${STATUS} } }`, {
          org: ORG,
        })
      ).data?.emailSending;

    const heraldKeys = async () =>
      (
        await ctx.pool.query<{
          id: string;
          name: string;
          scopes: string[];
          key_hash: string;
          revoked_at: Date | null;
        }>(
          "select id, name, scopes, key_hash, revoked_at from api_key where organization_id = $1 order by created_at",
          [ORG],
        )
      ).rows;

    const storedKeyId = async () =>
      (
        await ctx.pool.query(
          "select credentials->>'mantleKeyId' as id from channel_connection where organization_id = $1 and provider = 'herald'",
          [ORG],
        )
      ).rows[0]?.id as string | null | undefined;

    test("connecting gives Herald a people:read key for the workspace", async () => {
      const links: Link[] = [];
      mockHerald([], undefined, links);

      const result = await connectAs();
      expect(result.errors).toBeUndefined();
      expect(result.data?.connectHerald.contactsLinked).toBe(true);

      expect(links).toHaveLength(1);
      const [link] = links;
      expect(link?.authorization).toBe("Bearer hk_test");
      expect(link?.body.apiUrl).toBe(API_PUBLIC_URL!.replace(/\/$/, ""));
      expect(link?.body.apiKey).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);

      const keys = await heraldKeys();
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatchObject({
        name: "Herald",
        scopes: ["people:read"],
        revoked_at: null,
      });
      expect(keys[0]?.key_hash).toBe(hashApiKey(link!.body.apiKey, PEPPER));
      expect(await storedKeyId()).toBe(keys[0]?.id);

      // The key Herald holds reads this workspace
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      const verified = await verifyApiKey(ctx.db as any, PEPPER, link!.body.apiKey);
      expect(verified?.organizationId).toBe(ORG);

      expect(await sendingStatus()).toMatchObject({
        connected: true,
        contactsLinked: true,
      });
    });

    test("reconnecting rotates the key, revoking the one Herald held", async () => {
      const links: Link[] = [];
      mockHerald([], undefined, links);
      await connectAs();
      await connectAs();

      expect(links).toHaveLength(2);
      expect(links[0]?.body.apiKey).not.toBe(links[1]?.body.apiKey);

      const keys = await heraldKeys();
      expect(keys).toHaveLength(2);
      expect(keys[0]?.revoked_at).not.toBeNull();
      expect(keys[1]?.revoked_at).toBeNull();
      expect(await storedKeyId()).toBe(keys[1]?.id);
      expect(await sendingStatus()).toMatchObject({ contactsLinked: true });
    });

    test("a Herald failure still connects email sending, reporting contacts unlinked", async () => {
      mockHerald();
      failHeraldLink();

      const result = await connectAs();
      expect(result.errors).toBeUndefined();
      expect(result.data?.connectHerald).toMatchObject({
        connected: true,
        domains: ["topcrush.app"],
        contactsLinked: false,
      });

      // The key Herald never took is revoked, and none is recorded
      const keys = await heraldKeys();
      expect(keys.every((key) => key.revoked_at !== null)).toBe(true);
      expect(await storedKeyId()).toBeNull();
      expect(await sendingStatus()).toMatchObject({
        connected: true,
        contactsLinked: false,
      });
    });

    test("a failed rotation keeps the key Herald already holds", async () => {
      mockHerald();
      await connectAs();
      const [held] = await heraldKeys();

      failHeraldLink(503);
      expect((await relink()).errors?.[0]?.message).toContain("Try again");

      const keys = await heraldKeys();
      expect(keys.find((key) => key.id === held?.id)?.revoked_at).toBeNull();
      expect(await storedKeyId()).toBe(held?.id);
      expect(await sendingStatus()).toMatchObject({ contactsLinked: true });
    });

    test("switching Herald accounts revokes the old account's key", async () => {
      mockHerald();
      await connectAs("hk_old");
      const [old] = await heraldKeys();

      failHeraldLink();
      const result = await connectAs("hk_new");
      expect(result.data?.connectHerald.contactsLinked).toBe(false);

      const keys = await heraldKeys();
      expect(keys.find((key) => key.id === old?.id)?.revoked_at).not.toBeNull();
      expect(await storedKeyId()).toBeNull();
    });

    test("owners and admins retry linking with the stored connection", async () => {
      const links: Link[] = [];
      mockHerald([], undefined, links);
      failHeraldLink();
      await connectAs();
      expect(await sendingStatus()).toMatchObject({ contactsLinked: false });

      // Herald is back
      mswServer.resetHandlers();
      mockHerald([], undefined, links);

      expect((await relink(asMember)).errors?.[0]?.message).toContain(
        "owners and admins",
      );
      expect(links).toHaveLength(0);

      const result = await relink(asAdmin);
      expect(result.errors).toBeUndefined();
      expect(result.data?.linkHeraldContacts).toMatchObject({
        connected: true,
        contactsLinked: true,
      });
      expect(links).toHaveLength(1);
      expect(links[0]?.authorization).toBe("Bearer hk_test");
      expect(await sendingStatus()).toMatchObject({ contactsLinked: true });
    });

    test("linking needs a Herald connection in the workspace", async () => {
      mockHerald();
      expect((await relink()).errors?.[0]?.message).toContain("Connect Herald");
      expect(await heraldKeys()).toHaveLength(0);
    });

    test("without a server pepper no key is minted and Herald is not called", async () => {
      mockHerald();
      await connectAs();
      const before = (await heraldKeys()).length;

      const calls: string[] = [];
      const linked = await linkHeraldContacts(
        // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
        ctx.db as any,
        ORG,
        "hk_test",
        {
          pepper: "",
          fetchImpl: async (url) => {
            calls.push(url);
            return HttpResponse.json({ connected: true });
          },
        },
      );
      expect(linked).toBe(false);
      expect(calls).toEqual([]);
      expect(await heraldKeys()).toHaveLength(before);
    });

    test("calls Herald through the fetch it is given", async () => {
      mockHerald();
      await connectAs();

      const calls: { url: string; init: RequestInit }[] = [];
      const linked = await linkHeraldContacts(
        // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
        ctx.db as any,
        ORG,
        "hk_test",
        {
          apiUrl: "https://mantle.example/",
          fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return HttpResponse.json({ connected: true });
          },
        },
      );
      expect(linked).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${HERALD}/integrations/mantle`);
      expect(calls[0]?.init.method).toBe("PUT");
      expect(JSON.parse(String(calls[0]?.init.body)).apiUrl).toBe(
        "https://mantle.example",
      );
    });
  });

  describe("herald webhook", () => {
    const post = (org: string, body: unknown, secret = SECRET) => {
      const raw = JSON.stringify(body);
      const signature = createHmac("sha256", secret).update(raw).digest("hex");
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      return createHeraldWebhook({ db: ctx.db as any }).handle(
        new Request(`http://localhost/webhooks/herald/${org}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-herald-signature": signature,
          },
          body: raw,
        }),
      );
    };

    const sentCampaign = async () => {
      mockHerald();
      await connect();
      const { campaign, people } = await seed();
      await addRecipients(campaign, people);
      await send(campaign);
      return campaign;
    };

    const recipient = async (messageId: string) =>
      (
        await ctx.pool.query(
          "select status, opened_at, open_count, delivered_at from email_recipient where herald_message_id = $1",
          [messageId],
        )
      ).rows[0];

    test("records delivery and opens", async () => {
      await sentCampaign();
      const at = "2026-12-01T10:00:00.000Z";

      const first = await post(ORG, {
        event: "opened",
        messageId: "msg-1",
        timestamp: at,
      });
      expect(first.status).toBe(200);
      await post(ORG, { event: "opened", messageId: "msg-1", timestamp: at });

      const row = await recipient("msg-1");
      expect(row.status).toBe("delivered");
      expect(row.open_count).toBe(2);
      expect(new Date(row.opened_at).toISOString()).toBe(at);

      await post(ORG, { event: "bounced", messageId: "msg-1", timestamp: at });
      expect((await recipient("msg-1")).status).toBe("bounced");
    });

    test("rejects a bad signature and another workspace's events", async () => {
      await sentCampaign();

      expect(
        (await post(ORG, { event: "opened", messageId: "msg-1" }, "wrong"))
          .status,
      ).toBe(401);
      // No Herald connection for the other workspace
      expect(
        (await post(OTHER_ORG, { event: "opened", messageId: "msg-1" })).status,
      ).toBe(401);
      expect((await recipient("msg-1")).open_count).toBe(0);
    });
  });
});
