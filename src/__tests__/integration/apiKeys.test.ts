import { describe, expect, test } from "bun:test";

import {
  ApiKeysDisabledError,
  createApiKey,
  hashApiKey,
  verifyApiKey,
} from "lib/apiKeys";
import { createPeopleApi } from "lib/people/peopleApi";
import {
  createSavedView,
  fixturePersonIds,
  peopleFixture,
  seedPeopleFixture,
} from "test/factories/peopleFixture";
import { setupTestContext } from "test/setup/testContext";

const ORG = "org-api-keys";
const OTHER_ORG = "org-api-keys-other";
const owner = { id: "user-ak-owner", name: "Owner" };
const admin = { id: "user-ak-admin", name: "Admin" };
const member = { id: "user-ak-member", name: "Member" };
const outsider = { id: "user-ak-outsider", name: "Outsider" };
const PEPPER = process.env.API_KEY_PEPPER ?? "";

const CREATE = /* GraphQL */ `
  mutation ($input: CreateApiKeyInput!) {
    createApiKey(input: $input) { rowId name prefix scopes createdAt secret }
  }
`;

const REVOKE = /* GraphQL */ `
  mutation ($rowId: UUID!) { revokeApiKey(rowId: $rowId) }
`;

const LIST = /* GraphQL */ `
  {
    apiKeys { nodes { rowId organizationId name prefix scopes lastUsedAt revokedAt } }
  }
`;

interface Created {
  rowId: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: string;
  secret: string;
}

interface ViewsBody {
  data?: { id: string; name: string }[];
  error?: string;
}

interface PeopleBody {
  data?: { id: string; email: string | null; company: string | null }[];
  nextCursor?: string | null;
  error?: string;
}

describe("workspace API keys", () => {
  const ctx = setupTestContext();
  const as = (user: typeof owner, org = ORG, role = "owner") =>
    ctx.graphqlAs(user, [org], [role]);

  const create = async (org = ORG, name = "Herald") => {
    const result = await as(owner, org).execute<{ createApiKey: Created }>(
      CREATE,
      { input: { organizationId: org, name } },
    );
    expect(result.errors).toBeUndefined();
    return result.data!.createApiKey;
  };

  const get = async (path: string, key?: string | null, pepper?: string) => {
    const response = await createPeopleApi({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      ...(pepper !== undefined ? { pepper } : {}),
    }).handle(
      new Request(`http://localhost${path}`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
      }),
    );
    return { status: response.status, body: (await response.json()) as PeopleBody };
  };

  describe("lifecycle", () => {
    test("an owner or admin creates a key; the secret is shown once and stored only as a hash", async () => {
      const key = await create();
      expect(key.secret).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);
      expect(key.prefix).toBe(key.secret.slice(0, 9));
      expect(key.scopes).toEqual(["people:read"]);
      expect(key.name).toBe("Herald");

      const stored = (
        await ctx.pool.query("select * from api_key where id = $1", [key.rowId])
      ).rows[0];
      expect(stored.key_hash).toBe(hashApiKey(key.secret, PEPPER));
      expect(JSON.stringify(stored)).not.toContain(key.secret);

      const byAdmin = await as(admin, ORG, "admin").execute(CREATE, {
        input: { organizationId: ORG, name: "Other" },
      });
      expect(byAdmin.errors).toBeUndefined();
    });

    test("a member cannot create or revoke a key, but lists them without secrets", async () => {
      const key = await create();
      const asMember = as(member, ORG, "member");

      const created = await asMember.execute(CREATE, {
        input: { organizationId: ORG, name: "Mine" },
      });
      expect(created.errors?.[0]?.message).toContain("owners and admins");

      const revoked = await asMember.execute(REVOKE, { rowId: key.rowId });
      expect(revoked.errors?.[0]?.message).toContain("owners and admins");

      const list = await asMember.execute<{
        apiKeys: { nodes: { rowId: string; prefix: string; revokedAt: string | null }[] };
      }>(LIST);
      expect(list.errors).toBeUndefined();
      expect(list.data?.apiKeys.nodes).toHaveLength(1);
      expect(list.data?.apiKeys.nodes[0]?.prefix).toBe(key.prefix);
      expect(JSON.stringify(list.data)).not.toContain(key.secret);

      // The hash is not in the schema at all
      const hash = await asMember.execute(`{ apiKeys { nodes { keyHash } } }`);
      expect(hash.errors).toBeDefined();
    });

    test("keys are created and listed only within the caller's workspace", async () => {
      await create(OTHER_ORG);

      const created = await as(owner).execute(CREATE, {
        input: { organizationId: OTHER_ORG, name: "Sneaky" },
      });
      expect(created.errors).toBeDefined();

      const list = await as(owner).execute<{ apiKeys: { nodes: unknown[] } }>(LIST);
      expect(list.data?.apiKeys.nodes).toEqual([]);

      const anonymous = await ctx.graphql.execute(CREATE, {
        input: { organizationId: ORG, name: "Anon" },
      });
      expect(anonymous.errors).toBeDefined();
    });

    test("another workspace's owner cannot revoke a key", async () => {
      const key = await create();
      const result = await as(outsider, OTHER_ORG).execute(REVOKE, {
        rowId: key.rowId,
      });
      expect(result.errors).toBeDefined();
      expect((await get("/v1/people", key.secret)).status).toBe(200);
    });

    test("rejects a blank name and an unknown scope", async () => {
      const blank = await as(owner).execute(CREATE, {
        input: { organizationId: ORG, name: "   " },
      });
      expect(blank.errors?.[0]?.message).toContain("Name the key");

      const scoped = await as(owner).execute(CREATE, {
        input: { organizationId: ORG, name: "X", scopes: ["people:write"] },
      });
      expect(scoped.errors?.[0]?.message).toContain("available scopes");
    });

    test("a revoked key is refused", async () => {
      const key = await create();
      expect((await get("/v1/people", key.secret)).status).toBe(200);

      const result = await as(owner).execute<{ revokeApiKey: boolean }>(REVOKE, {
        rowId: key.rowId,
      });
      expect(result.data?.revokeApiKey).toBe(true);

      const after = await get("/v1/people", key.secret);
      expect(after.status).toBe(401);
      const list = await as(owner).execute<{
        apiKeys: { nodes: { revokedAt: string | null }[] };
      }>(LIST);
      expect(list.data?.apiKeys.nodes[0]?.revokedAt).not.toBeNull();
    });

    test("records when a key was last used", async () => {
      const key = await create();
      const lastUsed = async () =>
        (
          await ctx.pool.query("select last_used_at from api_key where id = $1", [
            key.rowId,
          ])
        ).rows[0].last_used_at as Date | null;

      expect(await lastUsed()).toBeNull();
      await get("/v1/people", key.secret);
      const first = await lastUsed();
      expect(first).not.toBeNull();

      // Throttled: a second read within the minute leaves it as it was
      await get("/v1/people", key.secret);
      expect(await lastUsed()).toEqual(first);
    });

    test("without a server pepper, keys can be neither created nor used", async () => {
      await expect(
        // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
        createApiKey(ctx.db as any, undefined, {
          organizationId: ORG,
          name: "X",
          scopes: ["people:read"],
        }),
      ).rejects.toBeInstanceOf(ApiKeysDisabledError);
      await expect(
        // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
        verifyApiKey(ctx.db as any, undefined, "mk_x"),
      ).rejects.toBeInstanceOf(ApiKeysDisabledError);

      const key = await create();
      expect((await get("/v1/people", key.secret, "")).status).toBe(503);
    });
  });

  describe("GET /v1/people", () => {
    test("missing, malformed and unknown keys are refused", async () => {
      await seedPeopleFixture(ctx.pool, ORG);
      const key = await create();

      expect((await get("/v1/people")).status).toBe(401);
      expect((await get("/v1/people", "not-a-key")).status).toBe(401);
      expect((await get("/v1/people", `${key.secret}x`)).status).toBe(401);
      expect(
        (await get("/v1/people", `mk_${"A".repeat(43)}`)).status,
      ).toBe(401);
      // A key hashed under another pepper is unknown here
      expect(
        (await get("/v1/people", key.secret, "another-pepper")).status,
      ).toBe(401);
    });

    test("a key without the people scope is forbidden", async () => {
      const secret = `mk_${"B".repeat(43)}`;
      await ctx.pool.query(
        "insert into api_key (organization_id, name, prefix, key_hash, scopes) values ($1, 'Other', 'mk_BBBBBB', $2, '{invoices:read}')",
        [ORG, hashApiKey(secret, PEPPER)],
      );

      const { status, body } = await get("/v1/people", secret);
      expect(status).toBe(403);
      expect(body.data).toBeUndefined();
    });

    test("reads only the key's workspace", async () => {
      await seedPeopleFixture(ctx.pool, ORG);
      await ctx.pool.query(
        "insert into person (organization_id, first_name, emails) values ($1, 'Other', '{other@x.test}')",
        [OTHER_ORG],
      );
      const key = await create();
      const otherKey = await create(OTHER_ORG);

      const mine = await get("/v1/people?limit=500", key.secret);
      expect(mine.status).toBe(200);
      expect(mine.body.data?.map((p) => p.id)).toEqual(fixturePersonIds());

      const theirs = await get("/v1/people", otherKey.secret);
      expect(theirs.body.data?.map((p) => p.id)).not.toContain(
        peopleFixture.people[0]!.id,
      );
      expect(theirs.body.data).toHaveLength(1);
    });

    test("a view from another workspace is not found", async () => {
      await seedPeopleFixture(ctx.pool, ORG);
      const key = await create();
      const otherView = await createSavedView(ctx.pool, OTHER_ORG, {});

      const result = await get(`/v1/people?view=${otherView}`, key.secret);
      expect(result.status).toBe(404);
      expect(result.body.data).toBeUndefined();
      expect((await get("/v1/people?view=nope", key.secret)).status).toBe(404);
    });

    test("narrows by a view and the consumer options, paging by cursor", async () => {
      await seedPeopleFixture(ctx.pool, ORG);
      const key = await create();
      const view = await createSavedView(ctx.pool, ORG, { fields: "rel:press" });
      const [ada, , , , , , tim] = peopleFixture.people;

      const all = await get(`/v1/people?view=${view}`, key.secret);
      expect(all.body.data).toHaveLength(4);

      const params = "require_email=true&require_consent=true&exclude_internal=true";
      const first = await get(`/v1/people?view=${view}&${params}&limit=1`, key.secret);
      expect(first.status).toBe(200);
      expect(first.body.data?.map((p) => p.id)).toEqual([ada!.id]);
      expect(first.body.data?.[0]).toMatchObject({
        email: "ada@press.test",
        company: "Acme Press",
      });
      expect(first.body.nextCursor).toBe(ada!.id);

      const second = await get(
        `/v1/people?view=${view}&${params}&limit=1&cursor=${first.body.nextCursor}`,
        key.secret,
      );
      expect(second.body.data?.map((p) => p.id)).toEqual([tim!.id]);
      expect(second.body.nextCursor).toBeNull();
    });

    test("rejects bad params", async () => {
      const key = await create();
      expect((await get("/v1/people?limit=ten", key.secret)).status).toBe(400);
      expect((await get("/v1/people?limit=-1", key.secret)).status).toBe(400);
      expect((await get("/v1/people?cursor=zzz", key.secret)).status).toBe(400);
      expect(
        (await get("/v1/people?require_email=maybe", key.secret)).status,
      ).toBe(400);
    });
  });

  describe("GET /v1/views", () => {
    const views = async (key?: string | null) => {
      const { status, body } = await get("/v1/views", key);
      return { status, body: body as ViewsBody };
    };

    test("lists the key's workspace's people views by position, then name", async () => {
      const key = await create();
      const later = await createSavedView(ctx.pool, ORG, {}, "Zebra");
      const alpha = await createSavedView(ctx.pool, ORG, {}, "Alpha");
      const first = await createSavedView(ctx.pool, ORG, {}, "Press");
      await ctx.pool.query(
        "update saved_view set position = case id when $1::uuid then 0 else 1 end where organization_id = $2",
        [first, ORG],
      );
      // Company views and other workspaces' views are left out
      await createSavedView(ctx.pool, ORG, {}, "Companies", "company");
      await createSavedView(ctx.pool, OTHER_ORG, {}, "Theirs");

      const { status, body } = await views(key.secret);
      expect(status).toBe(200);
      expect(body.data).toEqual([
        { id: first, name: "Press" },
        { id: alpha, name: "Alpha" },
        { id: later, name: "Zebra" },
      ]);
    });

    test("each key sees only its own workspace's views", async () => {
      await createSavedView(ctx.pool, ORG, {}, "Mine");
      const otherKey = await create(OTHER_ORG);

      const { status, body } = await views(otherKey.secret);
      expect(status).toBe(200);
      expect(body.data).toEqual([]);
    });

    test("refuses keys exactly as /v1/people does", async () => {
      expect((await views()).status).toBe(401);
      expect((await views("not-a-key")).status).toBe(401);

      const secret = `mk_${"C".repeat(43)}`;
      await ctx.pool.query(
        "insert into api_key (organization_id, name, prefix, key_hash, scopes) values ($1, 'Other', 'mk_CCCCCC', $2, '{invoices:read}')",
        [ORG, hashApiKey(secret, PEPPER)],
      );
      await createSavedView(ctx.pool, ORG, {}, "Hidden");
      const forbidden = await views(secret);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.data).toBeUndefined();

      const key = await create();
      await as(owner).execute(REVOKE, { rowId: key.rowId });
      expect((await views(key.secret)).status).toBe(401);
    });
  });
});
