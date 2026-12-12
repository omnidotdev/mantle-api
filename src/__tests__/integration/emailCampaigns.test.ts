import { createHmac } from "node:crypto";

import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { hashApiKey, verifyApiKey } from "lib/apiKeys";
import { API_PUBLIC_URL } from "lib/config/env.config";
import { linkHeraldContacts } from "lib/emailCampaigns/heraldContacts";
import { createHeraldWebhook } from "lib/emailCampaigns/heraldWebhook";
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

/** Herald's Mantle link answers with this status from now on */
const failHeraldLink = (status = 500) =>
  mswServer.use(
    http.put(`${HERALD}/integrations/mantle`, () =>
      HttpResponse.json({ error: "down" }, { status }),
    ),
  );

/**
 * Mock Herald: verified domains, webhook creation, and the Mantle link
 * (recorded in `links`)
 */
const mockHerald = (domains = ["topcrush.app"], links: Link[] = []) =>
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
  );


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

  /** A campaign sent from Mantle before the move to Herald, with one recipient */
  const seedSent = async (org = ORG) => {
    const ada = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Ada', 'Lovelace', '{ada@wapo.test}') returning id",
      [org],
    );
    const campaign = await one(
      `insert into email_campaign (organization_id, name, from_address, subject, html, status, sent_at)
       values ($1, 'Launch', 'Press <press@topcrush.app>', 'Pitch', '<p>Hi</p>', 'sent', now()) returning id`,
      [org],
    );
    const recipient = await one(
      `insert into email_recipient (campaign_id, person_id, email, status, herald_message_id, sent_at)
       values ($1, $2, 'ada@wapo.test', 'queued', 'msg-1', now()) returning id`,
      [campaign, ada],
    );
    return { campaign, recipient };
  };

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

  test("campaigns are history: none is created, edited, sent, or added to", async () => {
    const { campaign, recipient } = await seedSent();

    for (const mutation of [
      `mutation { createEmailCampaign(input: { emailCampaign: { organizationId: "${ORG}", name: "New", fromAddress: "a@topcrush.app", subject: "Hi" } }) { clientMutationId } }`,
      `mutation { updateEmailCampaign(input: { rowId: "${campaign}", patch: { subject: "Changed" } }) { clientMutationId } }`,
      `mutation { sendEmailCampaign(input: { campaignId: "${campaign}" }) { sent } }`,
      `mutation { addEmailCampaignRecipients(input: { campaignId: "${campaign}", personIds: [] }) { added } }`,
      `mutation { deleteEmailRecipient(input: { rowId: "${recipient}" }) { clientMutationId } }`,
    ]) {
      expect((await asMember().execute(mutation)).errors).toBeDefined();
    }
    expect(
      (
        await ctx.pool.query(
          "select count(*)::int as n from email_campaign where organization_id = $1",
          [ORG],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  test("a member marks a reply by hand, and nothing else on the recipient", async () => {
    const { recipient } = await seedSent();
    const repliedAt = "2026-12-02T09:00:00.000Z";

    const marked = await asMember().execute(
      `mutation ($input: UpdateEmailRecipientInput!) {
        updateEmailRecipient(input: $input) { emailRecipient { repliedAt } }
      }`,
      { input: { rowId: recipient, patch: { repliedAt } } },
    );
    expect(marked.errors).toBeUndefined();

    const status = await asMember().execute(
      `mutation ($input: UpdateEmailRecipientInput!) {
        updateEmailRecipient(input: $input) { clientMutationId }
      }`,
      { input: { rowId: recipient, patch: { status: "delivered" } } },
    );
    expect(status.errors).toBeDefined();

    const row = (
      await ctx.pool.query(
        "select status, replied_at from email_recipient where id = $1",
        [recipient],
      )
    ).rows[0];
    expect(row.status).toBe("queued");
    expect(new Date(row.replied_at).toISOString()).toBe(repliedAt);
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
      mockHerald(undefined, links);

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
      mockHerald(undefined, links);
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
      mockHerald(undefined, links);
      failHeraldLink();
      await connectAs();
      expect(await sendingStatus()).toMatchObject({ contactsLinked: false });

      // Herald is back
      mswServer.resetHandlers();
      mockHerald(undefined, links);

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
      return (await seedSent()).campaign;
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
