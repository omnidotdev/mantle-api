import { describe, expect, test } from "bun:test";

import {
  InvalidCursorError,
  SavedViewNotFoundError,
  resolvePeople,
} from "lib/people/resolvePeople";
import {
  createSavedView as createView,
  fixturePersonIds,
  peopleFixture,
  seedPeopleFixture as seedFixture,
} from "test/factories/peopleFixture";
import { setupTestContext } from "test/setup/testContext";

import type { ResolvePeopleOptions } from "lib/people/resolvePeople";

const ORG = "org-resolve-people";
const OTHER_ORG = "org-resolve-people-other";

const fixture = peopleFixture;

describe("resolvePeople", () => {
  const ctx = setupTestContext();
  // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
  const resolve = (options: ResolvePeopleOptions) => resolvePeople(ctx.db as any, options);

  /** Every page's ids, following the cursor to the end */
  const allIds = async (options: ResolvePeopleOptions) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const page = await resolve({ ...options, cursor });
      ids.push(...page.people.map((p) => p.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    return ids;
  };

  test("matches the shared filter contract", async () => {
    await seedFixture(ctx.pool, ORG);

    for (const [i, c] of fixture.cases.entries()) {
      const view = await createView(ctx.pool, ORG, c.filters, `Case ${i}`);
      const ids = await allIds({ organizationId: ORG, savedViewId: view });
      expect({ case: c.name, ids }).toEqual({ case: c.name, ids: c.expected });
    }
  });

  test("no view is every person in the workspace, never another's", async () => {
    await seedFixture(ctx.pool, ORG);
    await ctx.pool.query(
      "insert into person (organization_id, first_name, emails, email_consent) values ($1, 'Other', '{other@x.test}', true)",
      [OTHER_ORG],
    );

    expect(await allIds({ organizationId: ORG })).toEqual(
      fixturePersonIds(),
    );
  });

  test("returns each person's first email, names, primary company and flags", async () => {
    await seedFixture(ctx.pool, ORG);
    const { people } = await resolve({ organizationId: ORG });
    const byId = new Map(people.map((p) => [p.id, p]));

    expect(byId.get(fixture.people[1]!.id)).toEqual({
      id: fixture.people[1]!.id,
      email: "grace@navy.test",
      firstName: "Grace",
      lastName: "Hopper",
      fullName: "Grace Hopper",
      company: "Bolt Capital",
      tags: ["investor"],
      emailConsent: false,
      internal: false,
    });
    // Primary membership wins over the earlier one
    expect(byId.get(fixture.people[2]!.id)?.company).toBe("Bolt Capital");
    expect(byId.get(fixture.people[0]!.id)?.company).toBe("Acme Press");
    const cher = byId.get(fixture.people[3]!.id);
    expect(cher?.email).toBeNull();
    expect(cher?.fullName).toBe("Cher");
    expect(cher?.tags).toEqual([]);
    expect(cher?.company).toBeNull();
  });

  test("consumer options skip people without email, consent, or who are internal", async () => {
    await seedFixture(ctx.pool, ORG);
    const ids = (...indexes: number[]) =>
      indexes.map((i) => fixture.people[i]!.id).sort();

    expect(await allIds({ organizationId: ORG, requireEmail: true })).toEqual(
      ids(0, 1, 2, 4, 5, 6),
    );
    expect(await allIds({ organizationId: ORG, requireConsent: true })).toEqual(
      ids(0, 2, 3, 4, 5, 6),
    );
    expect(await allIds({ organizationId: ORG, excludeInternal: true })).toEqual(
      ids(0, 1, 3, 4, 6),
    );
    expect(
      await allIds({
        organizationId: ORG,
        requireEmail: true,
        requireConsent: true,
        excludeInternal: true,
      }),
    ).toEqual(ids(0, 4, 6));

    // Options narrow a view further
    const view = await createView(ctx.pool, ORG, { fields: "rel:press" });
    expect(
      await allIds({
        organizationId: ORG,
        savedViewId: view,
        requireEmail: true,
        requireConsent: true,
        excludeInternal: true,
      }),
    ).toEqual(ids(0, 6));
  });

  test("a blank first email counts as no email", async () => {
    const id = (
      await ctx.pool.query<{ id: string }>(
        "insert into person (organization_id, first_name, emails) values ($1, 'Blank', '{\"  \"}') returning id",
        [ORG],
      )
    ).rows[0]!.id;

    const { people } = await resolve({ organizationId: ORG });
    expect(people.find((p) => p.id === id)?.email).toBeNull();
    expect(
      (await resolve({ organizationId: ORG, requireEmail: true })).people,
    ).toEqual([]);
  });

  test("pages by id with a stable cursor and caps the page size", async () => {
    await seedFixture(ctx.pool, ORG);

    const first = await resolve({ organizationId: ORG, limit: 3 });
    expect(first.people).toHaveLength(3);
    expect(first.nextCursor).toBe(first.people[2]!.id);

    expect(await allIds({ organizationId: ORG, limit: 2 })).toEqual(
      fixturePersonIds(),
    );

    const last = await resolve({ organizationId: ORG, limit: 7 });
    expect(last.people).toHaveLength(7);
    expect(last.nextCursor).toBeNull();

    // Out-of-range sizes are clamped
    expect((await resolve({ organizationId: ORG, limit: 0 })).people).toHaveLength(1);
    expect((await resolve({ organizationId: ORG, limit: 10_000 })).people).toHaveLength(7);
  });

  test("a view from another workspace, a company view, or an unknown id is not found", async () => {
    await seedFixture(ctx.pool, ORG);
    const otherView = await createView(ctx.pool, OTHER_ORG, {});
    const companyView = await createView(ctx.pool, ORG, {}, "Companies", "company");

    for (const savedViewId of [
      otherView,
      companyView,
      "00000000-0000-4000-8000-ffffffffffff",
      "not-a-uuid",
    ]) {
      await expect(resolve({ organizationId: ORG, savedViewId })).rejects.toBeInstanceOf(
        SavedViewNotFoundError,
      );
    }
  });

  test("a cursor that is not an id is refused", async () => {
    await expect(
      resolve({ organizationId: ORG, cursor: "nope" }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });
});
