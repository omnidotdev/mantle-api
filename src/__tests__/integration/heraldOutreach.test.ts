import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

const HERALD = "https://api.herald.omni.dev";
const ORG = "org-herald-outreach";
const OTHER_ORG = "org-herald-outreach-other";
const member = { id: "user-ho-member", name: "Member" };

const START = `mutation ($org: String!, $view: UUID) {
  startHeraldEmail(organizationId: $org, savedViewId: $view) { audienceId created }
}`;

interface HeraldAudience {
  rowId: string;
  name: string;
  source: string;
  sourceRef: string | null;
}

/** A Herald holding `audiences`, answering lookups and creates against them */
const mockHerald = (audiences: HeraldAudience[], { fail = false } = {}) => {
  const created: { name: string; sourceRef?: string }[] = [];
  mswServer.use(
    http.post(`${HERALD}/graphql`, async ({ request }) => {
      if (fail) return HttpResponse.json({ error: "down" }, { status: 502 });
      const { query, variables } = (await request.json()) as {
        query: string;
        variables?: {
          filter?: { sourceRef: { equalTo?: string; isNull?: boolean } };
          input?: { name: string; source: string; sourceRef?: string };
        };
      };
      if (query.includes("createAudience")) {
        const input = variables!.input!;
        created.push({ name: input.name, sourceRef: input.sourceRef });
        const rowId = `aud-${audiences.length + 1}`;
        audiences.push({
          rowId,
          name: input.name,
          source: input.source,
          sourceRef: input.sourceRef ?? null,
        });
        return HttpResponse.json({
          data: { createAudience: { audienceId: rowId } },
        });
      }
      if (variables?.filter) {
        const ref = variables.filter.sourceRef;
        const match = audiences.filter(
          (a) =>
            a.source === "mantle" &&
            (ref.isNull ? a.sourceRef === null : a.sourceRef === ref.equalTo),
        );
        return HttpResponse.json({
          data: { audiences: { nodes: match.map(({ rowId }) => ({ rowId })) } },
        });
      }
      return HttpResponse.json({
        data: {
          audiences: { nodes: audiences.map(({ name }) => ({ name })) },
        },
      });
    }),
  );
  return created;
};

describe("startHeraldEmail", () => {
  const ctx = setupTestContext();
  const as = (orgs = [ORG]) => ctx.graphqlAs(member, orgs, ["member"]);

  const connectHerald = () =>
    ctx.pool.query(
      `insert into channel_connection (organization_id, provider, status, credentials)
       values ($1, 'herald', 'active', $2)`,
      [ORG, JSON.stringify({ apiKey: "hk_outreach", webhookSecret: "whsec" })],
    );
  const view = async (name: string, org = ORG, entity = "person") =>
    (
      await ctx.pool.query<{ id: string }>(
        "insert into saved_view (organization_id, entity, name) values ($1, $2, $3) returning id",
        [org, entity, name],
      )
    ).rows[0]!.id;

  const start = (viewId: string | null, orgs = [ORG]) =>
    as(orgs).execute<{
      startHeraldEmail: { audienceId: string; created: boolean };
    }>(START, { org: ORG, view: viewId });

  test("makes the view's Herald audience once, then reuses it", async () => {
    await connectHerald();
    const press = await view("Press");
    const audiences: HeraldAudience[] = [
      { rowId: "aud-1", name: "Press", source: "herald", sourceRef: null },
    ];
    const created = mockHerald(audiences);

    const first = await start(press);
    expect(first.errors).toBeUndefined();
    expect(first.data?.startHeraldEmail).toEqual({
      audienceId: "aud-2",
      created: true,
    });
    // "Press" is taken by a Herald audience, so the new one is numbered
    expect(created).toEqual([{ name: "Press 2", sourceRef: press }]);

    const again = await start(press);
    expect(again.data?.startHeraldEmail).toEqual({
      audienceId: "aud-2",
      created: false,
    });
    expect(created).toHaveLength(1);
  });

  test("without a view, uses the every-contact audience", async () => {
    await connectHerald();
    const created = mockHerald([]);
    const res = await start(null);
    expect(res.data?.startHeraldEmail.created).toBe(true);
    expect(created).toEqual([
      { name: "All Mantle contacts", sourceRef: undefined },
    ]);
  });

  test("refuses another workspace's view, and company views", async () => {
    await connectHerald();
    mockHerald([]);
    const theirs = await view("Theirs", OTHER_ORG);
    expect((await start(theirs)).errors?.[0]?.message).toBe(
      "That view could not be found",
    );
    const companies = await view("Accounts", ORG, "company");
    expect((await start(companies)).errors?.[0]?.message).toBe(
      "That view could not be found",
    );
  });

  test("asks to connect Herald first, and reports Herald being down plainly", async () => {
    mockHerald([]);
    expect((await start(null)).errors?.[0]?.message).toBe(
      "Connect Herald in Settings first",
    );
    await connectHerald();
    mockHerald([], { fail: true });
    expect((await start(null)).errors?.[0]?.message).toContain(
      "Couldn't start the email in Herald",
    );
  });

  test("other workspaces' members cannot start one", async () => {
    await connectHerald();
    mockHerald([]);
    expect((await start(null, [OTHER_ORG])).errors?.[0]?.message).toBe(
      "Not authorized for this workspace",
    );
  });
});
