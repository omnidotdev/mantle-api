import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { setModule } from "lib/modules";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";

/**
 * Partner prospects: Mantle readies a contact view of prospects, its Herald
 * audience and an invite template, and never sends anything. Herald is a
 * mock here
 */

const HERALD = "https://api.herald.omni.dev";
const ORG = "org-partner-prospects";
const owner = { id: "user-prospects-owner", name: "Brian" };
const member = { id: "user-prospects-member", name: "Member" };

const PREPARE = /* GraphQL */ `
  mutation ($organizationId: String!) {
    preparePartnerInvite(organizationId: $organizationId) {
      savedViewId
      audienceId
      templateId
      templateCreated
    }
  }
`;

type Prepared = {
  preparePartnerInvite: {
    savedViewId: string;
    audienceId: string;
    templateId: string;
    templateCreated: boolean;
  };
};

const errorCode = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

/** A Herald keeping its audiences and templates, refusing any send */
const mockHerald = () => {
  const templates: Record<string, unknown>[] = [];
  const audiences: Record<string, unknown>[] = [];
  const operations: string[] = [];
  mswServer.use(
    http.post(`${HERALD}/graphql`, async ({ request }) => {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables?: Record<string, never>;
      };
      operations.push(query);
      if (/send|broadcast/i.test(query))
        return HttpResponse.json({ errors: [{ message: "no sends here" }] });
      if (query.includes("createTemplate")) {
        templates.push(variables!.input);
        return HttpResponse.json({
          data: { createTemplate: { templateId: `tpl-${templates.length}` } },
        });
      }
      if (query.includes("templates(")) {
        return HttpResponse.json({
          data: {
            templates: {
              nodes: templates.map((_, i) => ({ rowId: `tpl-${i + 1}` })),
            },
          },
        });
      }
      if (query.includes("createAudience")) {
        audiences.push(variables!.input);
        return HttpResponse.json({
          data: { createAudience: { audienceId: `aud-${audiences.length}` } },
        });
      }
      if (query.includes("audiences(filter"))
        return HttpResponse.json({
          data: {
            audiences: {
              nodes: audiences.map((_, i) => ({ rowId: `aud-${i + 1}` })),
            },
          },
        });
      return HttpResponse.json({ data: { audiences: { nodes: [] } } });
    }),
  );
  return { templates, audiences, operations };
};

describe("preparePartnerInvite", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG], ["owner"]);

  const seed = async ({ herald = true } = {}) => {
    await setModule(ctx.db, ORG, "partners", true);
    await ctx.pool.query(
      "update organization_settings set company_name = 'MatterForge LLC' where organization_id = $1",
      [ORG],
    );
    if (herald)
      await ctx.pool.query(
        `insert into channel_connection (organization_id, provider, status, credentials)
         values ($1, 'herald', 'active', $2)`,
        [ORG, JSON.stringify({ apiKey: "hk_prospects" })],
      );
    const { rows } = await ctx.pool.query<{ id: string }>(
      "insert into partner_program (organization_id, name, buyer_discount_percent, minimum_payout, hold_days) values ($1, 'Creators', 10, 25, 30) returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.10)",
      [ORG, rows[0]!.id],
    );
  };

  test("readies the view, audience and template, sending nothing", async () => {
    await seed();
    const herald = mockHerald();

    const result = await asOwner().execute<Prepared>(PREPARE, {
      organizationId: ORG,
    });
    expect(result.errors).toBeUndefined();
    expect(result.data?.preparePartnerInvite).toMatchObject({
      audienceId: "aud-1",
      templateId: "tpl-1",
      templateCreated: true,
    });

    const [view] = (
      await ctx.pool.query(
        "select id, name, filters from saved_view where organization_id = $1",
        [ORG],
      )
    ).rows;
    expect(view).toMatchObject({
      name: "Partner prospects",
      filters: { tag: "partner prospect" },
    });
    expect(herald.audiences[0]).toMatchObject({
      name: "Partner prospects",
      source: "mantle",
      sourceRef: view?.id,
    });

    const [template] = herald.templates as {
      name: string;
      subject: string;
      text: string;
    }[];
    expect(template?.name).toBe("Partner invite");
    expect(template?.subject).toBe("Partnering with MatterForge");
    expect(template?.text).toContain("Hi {{firstName}},");
    expect(template?.text).toContain("10% off the products it covers");
    expect(template?.text).toContain("you earn 10% of what they pay");
    expect(template?.text).toContain("once your balance reaches $25");
    expect(template?.text).toContain("Brian\nMatterForge");
    expect(template?.text).not.toMatch(/\[[A-Z ]+\]/);

    expect(herald.operations.some((q) => /send|broadcast/i.test(q))).toBe(
      false,
    );

    // Again: the same view, audience and template, nothing new
    const again = await asOwner().execute<Prepared>(PREPARE, {
      organizationId: ORG,
    });
    expect(again.data?.preparePartnerInvite).toMatchObject({
      savedViewId: view?.id,
      audienceId: "aud-1",
      templateId: "tpl-1",
      templateCreated: false,
    });
    expect(herald.templates).toHaveLength(1);
  });

  test("invites a link program to share a link, paid on plans for its months", async () => {
    await seed();
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev', recurring_months = 12 where organization_id = $1",
      [ORG],
    );
    const herald = mockHerald();

    const result = await asOwner().execute<Prepared>(PREPARE, {
      organizationId: ORG,
    });
    expect(result.errors).toBeUndefined();

    const [template] = herald.templates as { text: string }[];
    expect(template?.text).toContain("You'd get your own link to share.");
    expect(template?.text).toContain(
      "you earn 10% of what they pay for MatterForge plans for 12 months from their first payment",
    );
    expect(template?.text).not.toMatch(/% off|\[[A-Z ]+\]/);
  });

  test("invites a link program with no recurring months to earn on the first payment alone", async () => {
    await seed();
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev', recurring_months = null where organization_id = $1",
      [ORG],
    );
    const herald = mockHerald();

    const result = await asOwner().execute<Prepared>(PREPARE, {
      organizationId: ORG,
    });
    expect(result.errors).toBeUndefined();

    const [template] = herald.templates as { text: string }[];
    expect(template?.text).toContain(
      "When someone clicks it and makes a new MatterForge account within 30 days, you earn 10% of their first payment for MatterForge plans.",
    );
    expect(template?.text).not.toMatch(/months|\[[A-Z ]+\]/);
  });

  test("invites a program with a Halo store to a shop code, even beside a link site", async () => {
    await seed();
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev', halo_store_id = gen_random_uuid() where organization_id = $1",
      [ORG],
    );
    const herald = mockHerald();

    const result = await asOwner().execute<Prepared>(PREPARE, {
      organizationId: ORG,
    });
    expect(result.errors).toBeUndefined();

    const [template] = herald.templates as { text: string }[];
    expect(template?.text).toContain("10% off the products it covers");
    expect(template?.text).not.toContain("your own link to share");
  });

  test("refuses an invite with blanks it cannot fill, before readying anything", async () => {
    await seed();
    await ctx.pool.query(
      "delete from commission_rule where organization_id = $1",
      [ORG],
    );
    const herald = mockHerald();

    const result = await asOwner().execute(PREPARE, { organizationId: ORG });
    expect(errorCode(result)).toBe("INVITE_INCOMPLETE");
    expect(result.errors?.[0]?.message).toContain("([RATE])");
    expect(herald.operations).toHaveLength(0);
    const views = await ctx.pool.query(
      "select id from saved_view where organization_id = $1",
      [ORG],
    );
    expect(views.rows).toHaveLength(0);
  });

  test("needs Herald, and owners or admins", async () => {
    await seed({ herald: false });
    mockHerald();

    const noHerald = await asOwner().execute(PREPARE, { organizationId: ORG });
    expect(errorCode(noHerald)).toBe("HERALD_NOT_CONNECTED");

    const byMember = await ctx
      .graphqlAs(member, [ORG], ["member"])
      .execute(PREPARE, { organizationId: ORG });
    expect(errorCode(byMember)).toBe("FORBIDDEN");
  });
});
