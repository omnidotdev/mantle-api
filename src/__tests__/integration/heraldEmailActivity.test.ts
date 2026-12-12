import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

const HERALD = "https://api.herald.omni.dev";
const ORG = "org-herald-activity";
const OTHER_ORG = "org-herald-activity-other";
const member = { id: "user-ha-member", name: "Member" };

const QUERY = `query ($org: String!, $personId: UUID, $since: Datetime, $first: Int) {
  heraldEmailActivity(organizationId: $org, personId: $personId, since: $since, first: $first) {
    connected
    hasMore
    copies { personId email broadcastName subject state openCount repliedAt }
  }
}`;

interface Activity {
  connected: boolean;
  hasMore: boolean;
  copies: Array<Record<string, unknown>>;
}

/** Herald answers activity queries, recording the key and variables it got */
const mockHerald = (
  calls: { authorization: string | null; variables: unknown }[],
  status = 200,
) =>
  mswServer.use(
    http.post(`${HERALD}/graphql`, async ({ request }) => {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables: unknown;
      };
      if (!query.includes("mantleEmailActivity"))
        return HttpResponse.json({ errors: [{ message: "unexpected" }] });
      calls.push({
        authorization: request.headers.get("authorization"),
        variables,
      });
      if (status !== 200)
        return HttpResponse.json({ error: "down" }, { status });
      return HttpResponse.json({
        data: {
          mantleEmailActivity: {
            hasMore: false,
            copies: [
              {
                messageId: "m-1",
                mantlePersonId: "11111111-1111-4111-8111-111111111111",
                address: "ada@wapo.test",
                broadcastId: "b-1",
                broadcastName: "Press pitch",
                subject: "A story for you",
                state: "replied",
                sentAt: "2026-12-01T10:00:00.000Z",
                openedAt: "2026-12-01T11:00:00.000Z",
                openCount: 2,
                clickedAt: null,
                repliedAt: "2026-12-01T12:00:00.000Z",
              },
            ],
          },
        },
      });
    }),
  );

describe("heraldEmailActivity", () => {
  const ctx = setupTestContext();
  const asMember = (orgs = [ORG]) => ctx.graphqlAs(member, orgs, ["member"]);

  const connectHerald = (org = ORG) =>
    ctx.pool.query(
      `insert into channel_connection (organization_id, provider, status, credentials)
       values ($1, 'herald', 'active', $2)`,
      [org, JSON.stringify({ apiKey: "hk_activity", webhookSecret: "whsec" })],
    );

  const read = async (
    variables: Record<string, unknown> = {},
    orgs = [ORG],
  ) =>
    asMember(orgs).execute<{ heraldEmailActivity: Activity }>(QUERY, {
      org: ORG,
      ...variables,
    });

  test("reads as not connected until Herald is connected", async () => {
    const calls: { authorization: string | null; variables: unknown }[] = [];
    mockHerald(calls);
    const res = await read();
    expect(res.errors).toBeUndefined();
    expect(res.data?.heraldEmailActivity).toEqual({
      connected: false,
      hasMore: false,
      copies: [],
    });
    expect(calls).toHaveLength(0);
  });

  test("reads a contact's email from Herald with the workspace's key", async () => {
    await connectHerald();
    const calls: { authorization: string | null; variables: unknown }[] = [];
    mockHerald(calls);
    const personId = "11111111-1111-4111-8111-111111111111";
    const res = await read({ personId, first: 900 });
    expect(res.errors).toBeUndefined();
    expect(res.data?.heraldEmailActivity).toEqual({
      connected: true,
      hasMore: false,
      copies: [
        {
          personId,
          email: "ada@wapo.test",
          broadcastName: "Press pitch",
          subject: "A story for you",
          state: "replied",
          openCount: 2,
          repliedAt: "2026-12-01T12:00:00.000Z",
        },
      ],
    });
    expect(calls).toEqual([
      {
        authorization: "Bearer hk_activity",
        variables: { personId, since: null, first: 500, offset: 0 },
      },
    ]);
  });

  test("a Herald outage is a clear error, not a crash", async () => {
    await connectHerald();
    mockHerald([], 503);
    const res = await read();
    expect(res.errors?.[0]?.message).toBe(
      "Couldn't load email activity from Herald",
    );
  });

  test("another workspace's members cannot read it", async () => {
    await connectHerald();
    mockHerald([]);
    const res = await read({}, [OTHER_ORG]);
    expect(res.errors?.[0]?.message).toBe("Not authorized for this workspace");
  });
});
