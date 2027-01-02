import { describe, expect, test } from "bun:test";
import { useGrafast } from "grafast/envelop";
import { createYoga } from "graphql-yoga";
import { createWithPgClient } from "postgraphile/adaptors/pg";

import { createApiKey } from "lib/apiKeys";
import authenticationPlugin from "lib/graphql/plugins/authentication.plugin";
import { setModule } from "lib/modules";
import {
  APPLICATIONS_PER_HOUR,
  approvePartnerApplication,
  submitPartnerApplication,
  validateApplication,
} from "lib/partners/applications";
import { codeCandidates } from "lib/partners/channelCodes";
import { codeAlerts } from "lib/partners/codes";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";

/**
 * Partner applications: a brand's site posts them with a `partners:apply`
 * key, which can do nothing else; owners and admins approve (a partner on
 * the program's terms with a code named after them, nothing sent) or decline
 */

const ORG = "org-partner-applications";
const OTHER_ORG = "org-partner-applications-other";
const PEPPER = process.env.API_KEY_PEPPER ?? "";
const owner = { id: "user-applications-owner", name: "Owner" };
const member = { id: "user-applications-member", name: "Member" };

type Body<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
};

const errorCode = (result: ExecutionResult<unknown> | Body<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

const SUBMIT = /* GraphQL */ `
  mutation ($input: SubmitPartnerApplicationInput!) {
    submitPartnerApplication(input: $input) { received }
  }
`;

const APPROVE = /* GraphQL */ `
  mutation ($input: ApprovePartnerApplicationInput!) {
    approvePartnerApplication(input: $input) {
      code
      partner { rowId status }
      partnerApplication { status }
    }
  }
`;

const DECLINE = /* GraphQL */ `
  mutation ($input: DeclinePartnerApplicationInput!) {
    declinePartnerApplication(input: $input) { partnerApplication { status } }
  }
`;

describe("partner applications", () => {
  const ctx = setupTestContext();
  const asOwner = (org = ORG) => ctx.graphqlAs(owner, [org], ["owner"]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** The server's GraphQL pipeline, called with a workspace API key */
  const sendWithKey = async <T>(
    key: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Body<T>> => {
    const { pool, db } = globalThis.__TEST_DATABASE__;
    const yoga = createYoga({
      schema: globalThis.__TEST_SCHEMA__,
      plugins: [authenticationPlugin, useGrafast()],
      context: async ({ request }) => ({
        request,
        db,
        withPgClient: createWithPgClient({ pool }),
        pgSubscriber: null,
      }),
    });
    const res = await yoga.fetch("http://localhost:4001/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ query, variables }),
    });

    return (await res.json()) as Body<T>;
  };

  const mint = async (scopes: string[], org = ORG) =>
    (
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      await createApiKey(ctx.db as any, PEPPER, {
        organizationId: org,
        name: "Site",
        scopes,
      })
    ).secret;

  const seed = async ({
    etsy = true,
    haloStoreId = null,
  }: { etsy?: boolean; haloStoreId?: string | null } = {}) => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await one(
      "insert into partner_program (organization_id, name, etsy_shop, halo_store_id) values ($1, 'Creators', $2, $3) returning id",
      [ORG, etsy ? "matterforgeco" : null, haloStoreId],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.10)",
      [ORG, programId],
    );
    return { programId };
  };

  const applications = async () =>
    (
      await ctx.pool.query(
        "select id, name, email, channels, status, partner_id, decline_note from partner_application where organization_id = $1 order by created_at",
        [ORG],
      )
    ).rows;

  const apply = (input: Record<string, unknown> = {}) => ({
    name: "Audrey Hale",
    email: "Audrey@Example.com",
    channels: ["https://instagram.com/audrey", "https://tiktok.com/@audrey"],
    audienceSize: "12k on Instagram",
    message: "I love your wall art.",
    source: "matterforge.io",
    ...input,
  });

  test("a partners:apply key submits into its own workspace", async () => {
    await seed();
    const key = await mint(["partners:apply"]);

    const result = await sendWithKey<{
      submitPartnerApplication: { received: boolean };
    }>(key, SUBMIT, { input: apply() });

    expect(result.errors).toBeUndefined();
    expect(result.data?.submitPartnerApplication.received).toBe(true);
    const [row] = await applications();
    expect(row).toMatchObject({
      name: "Audrey Hale",
      email: "audrey@example.com",
      status: "new",
      channels: ["https://instagram.com/audrey", "https://tiktok.com/@audrey"],
    });
  });

  test("a partners:apply key reaches nothing else", async () => {
    await seed();
    const key = await mint(["partners:apply"]);

    const read = await sendWithKey(
      key,
      `{ partnerApplications { nodes { email } } }`,
    );
    expect(errorCode(read)).toBe("FORBIDDEN");

    const partners = await sendWithKey(key, `{ partners { nodes { rowId } } }`);
    expect(errorCode(partners)).toBe("FORBIDDEN");

    const approve = await sendWithKey(key, APPROVE, {
      input: { applicationId: crypto.randomUUID() },
    });
    expect(errorCode(approve)).toBe("FORBIDDEN");
  });

  test("a key without partners:apply cannot submit", async () => {
    await seed();
    const key = await mint(["partners:read"]);

    const result = await sendWithKey(key, SUBMIT, { input: apply() });
    expect(errorCode(result)).toBe("FORBIDDEN");
    expect(await applications()).toHaveLength(0);
  });

  test("a key cannot submit into another workspace", async () => {
    await seed();
    await setModule(ctx.db, OTHER_ORG, "partners", true);
    const key = await mint(["partners:apply"]);

    const result = await sendWithKey(key, SUBMIT, {
      input: apply({ organizationId: OTHER_ORG }),
    });
    expect(errorCode(result)).toBe("FORBIDDEN");
  });

  test("refused while the workspace takes no applications", async () => {
    // Partners off
    const key = await mint(["partners:apply"]);
    const off = await sendWithKey(key, SUBMIT, { input: apply() });
    expect(errorCode(off)).toBe("NOT_ACCEPTING");

    // Partners on but every program paused
    await seed();
    await ctx.pool.query(
      "update partner_program set status = 'paused' where organization_id = $1",
      [ORG],
    );
    const paused = await sendWithKey(key, SUBMIT, { input: apply() });
    expect(errorCode(paused)).toBe("NOT_ACCEPTING");
  });

  test("validates what the site posts", () => {
    expect(() => validateApplication(apply({ name: "  " }))).toThrow(
      "Add your name.",
    );
    expect(() => validateApplication(apply({ email: "not-an-email" }))).toThrow(
      "Add a valid email address.",
    );
    expect(() =>
      validateApplication(
        apply({ channels: Array.from({ length: 11 }, (_, i) => `c${i}`) }),
      ),
    ).toThrow("List up to 10 channels.");
    expect(() =>
      validateApplication(apply({ message: "x".repeat(5001) })),
    ).toThrow("Keep your message under 5,000 characters.");

    expect(
      validateApplication(
        apply({ channels: [" a ", "a", "", null], name: " Audrey   Hale " }),
      ),
    ).toMatchObject({ name: "Audrey Hale", channels: ["a"] });
  });

  test("applying again while it waits updates it", async () => {
    await seed();

    await submitPartnerApplication(ctx.db, ORG, apply());
    await submitPartnerApplication(
      ctx.db,
      ORG,
      apply({ email: "audrey@example.com", message: "Updated" }),
    );

    const rows = await applications();
    expect(rows).toHaveLength(1);
    const [message] = (
      await ctx.pool.query("select message from partner_application")
    ).rows;
    expect(message?.message).toBe("Updated");
  });

  test("limits applications per hour", async () => {
    await seed();
    for (let i = 0; i < APPLICATIONS_PER_HOUR; i++)
      await submitPartnerApplication(
        ctx.db,
        ORG,
        apply({ email: `p${i}@example.com` }),
      );

    await expect(
      submitPartnerApplication(ctx.db, ORG, apply({ email: "late@example.com" })),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  test("approving adds a partner with a code to create in Etsy, sending nothing", async () => {
    await seed();
    const id = await submitPartnerApplication(ctx.db, ORG, apply());

    const result = await asOwner().execute<{
      approvePartnerApplication: {
        code: string;
        partner: { rowId: string; status: string };
        partnerApplication: { status: string };
      };
    }>(APPROVE, { input: { applicationId: id } });

    expect(result.errors).toBeUndefined();
    expect(result.data?.approvePartnerApplication).toMatchObject({
      code: "AUDREY",
      partner: { status: "approved" },
      partnerApplication: { status: "approved" },
    });

    const [code] = (
      await ctx.pool.query(
        "select code, etsy_coupon_pending from referral_code where organization_id = $1",
        [ORG],
      )
    ).rows;
    expect(code).toEqual({ code: "AUDREY", etsy_coupon_pending: true });

    const [person] = (
      await ctx.pool.query(
        "select first_name, last_name, emails, tags from person where organization_id = $1",
        [ORG],
      )
    ).rows;
    expect(person).toEqual({
      first_name: "Audrey",
      last_name: "Hale",
      emails: ["audrey@example.com"],
      tags: ["partner"],
    });

    // Nothing was sent: no onboarding request, no welcome
    const [partner] = (
      await ctx.pool.query(
        "select onboarding_sent_on, onboarding_document_id from partner where organization_id = $1",
        [ORG],
      )
    ).rows;
    expect(partner).toEqual({
      onboarding_sent_on: null,
      onboarding_document_id: null,
    });

    const alerts = await asOwner().execute<{
      partnerCodeAlerts: { couponsToCreate: { code: string }[] };
    }>(
      /* GraphQL */ `
        query ($organizationId: String!) {
          partnerCodeAlerts(organizationId: $organizationId) {
            couponsToCreate { code partnerName }
          }
        }
      `,
      { organizationId: ORG },
    );
    expect(alerts.data?.partnerCodeAlerts.couponsToCreate).toEqual([
      { code: "AUDREY", partnerName: "Audrey Hale" } as never,
    ]);

    // Approving again changes nothing
    const again = await asOwner().execute<{
      approvePartnerApplication: { code: string };
    }>(APPROVE, { input: { applicationId: id } });
    expect(again.data?.approvePartnerApplication.code).toBe("AUDREY");
    const counts = (
      await ctx.pool.query(
        "select (select count(*)::int from partner) AS partners, (select count(*)::int from referral_code) AS codes",
      )
    ).rows[0];
    expect(counts).toEqual({ partners: 1, codes: 1 });
  });

  test("a Halo program's code waits to be created in Halo", async () => {
    await seed({
      etsy: false,
      haloStoreId: "8bed502c-0000-4000-8000-000000000001",
    });
    const id = await submitPartnerApplication(ctx.db, ORG, apply());
    await approvePartnerApplication(ctx.db, {
      organizationId: ORG,
      applicationId: id,
      reviewer: owner.id,
    });

    const [code] = (
      await ctx.pool.query(
        "select code, channel, etsy_coupon_pending from referral_code",
      )
    ).rows;
    expect(code).toEqual({
      code: "AUDREY",
      channel: "halo",
      etsy_coupon_pending: true,
    });

    const query = async (text: string, values: unknown[]) =>
      (await ctx.pool.query(text, values)).rows;
    const alerts = await codeAlerts(query, ORG);
    expect(alerts.couponsToCreate).toMatchObject([
      { code: "AUDREY", channel: "halo" },
    ]);
  });

  test("a link program never gives out a code its referral link cannot carry", async () => {
    const { programId } = await seed({ etsy: false });
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev' where id = $1",
      [programId],
    );

    // A code asked for that is too short is refused, saying why
    const first = await submitPartnerApplication(ctx.db, ORG, apply());
    await expect(
      approvePartnerApplication(ctx.db, {
        organizationId: ORG,
        applicationId: first,
        reviewer: owner.id,
        code: "a",
      }),
    ).rejects.toMatchObject({ code: "INVALID_CODE" });

    // A one-letter name gets a longer code than the name alone
    const short = await submitPartnerApplication(
      ctx.db,
      ORG,
      apply({ name: "Q", email: "q@example.com" }),
    );
    const approved = await approvePartnerApplication(ctx.db, {
      organizationId: ORG,
      applicationId: short,
      reviewer: owner.id,
    });
    expect(approved.code).toBe("Q2");
  });

  test("a link program's code is a referral link code, live at once and never listed", async () => {
    const { programId } = await seed({ etsy: false });
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev' where id = $1",
      [programId],
    );
    const id = await submitPartnerApplication(ctx.db, ORG, apply());
    const approved = await approvePartnerApplication(ctx.db, {
      organizationId: ORG,
      applicationId: id,
      reviewer: owner.id,
    });

    const [code] = (
      await ctx.pool.query(
        "select code, channel, etsy_coupon_pending from referral_code",
      )
    ).rows;
    expect(code).toEqual({
      code: "AUDREY",
      channel: "link",
      etsy_coupon_pending: false,
    });

    // Switched off, or its partner removed, it is not an Etsy coupon to turn off
    await ctx.pool.query("update referral_code set active = false");
    await ctx.pool.query("update partner set status = 'removed' where id = $1", [
      approved.partnerId,
    ]);
    const query = async (text: string, values: unknown[]) =>
      (await ctx.pool.query(text, values)).rows;
    const alerts = await codeAlerts(query, ORG);
    expect(alerts.couponsToCreate).toEqual([]);
    expect(alerts.couponsToTurnOff).toEqual([]);
  });

  test("a non-Etsy program's code is not listed to create", async () => {
    await seed({ etsy: false });
    const id = await submitPartnerApplication(ctx.db, ORG, apply());
    await approvePartnerApplication(ctx.db, {
      organizationId: ORG,
      applicationId: id,
      reviewer: owner.id,
    });

    const [code] = (
      await ctx.pool.query("select etsy_coupon_pending from referral_code")
    ).rows;
    expect(code?.etsy_coupon_pending).toBe(false);
  });

  test("approving uses an existing contact and skips taken codes", async () => {
    const { programId } = await seed();
    const personId = await one(
      "insert into person (organization_id, first_name, emails, tags) values ($1, 'Aud', ARRAY['AUDREY@example.com'], ARRAY['vip']) returning id",
      [ORG],
    );
    // AUDREY is another partner's code already
    const otherPerson = await one(
      "insert into person (organization_id, first_name) values ($1, 'Other') returning id",
      [ORG],
    );
    const other = await one(
      "insert into partner (organization_id, program_id, person_id) values ($1, $2, $3) returning id",
      [ORG, programId, otherPerson],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUDREY')",
      [ORG, other],
    );

    const id = await submitPartnerApplication(ctx.db, ORG, apply());
    const approved = await approvePartnerApplication(ctx.db, {
      organizationId: ORG,
      applicationId: id,
      reviewer: owner.id,
    });

    expect(approved.code).toBe("AUDREYH");
    const [person] = (
      await ctx.pool.query("select id, tags from person where id = $1", [
        personId,
      ])
    ).rows;
    expect(person?.tags).toEqual(["vip", "partner"]);
    const [partner] = (
      await ctx.pool.query("select person_id from partner where id = $1", [
        approved.partnerId,
      ])
    ).rows;
    expect(partner?.person_id).toBe(personId);
  });

  test("a code the owner asks for must be free", async () => {
    const { programId } = await seed();
    const otherPerson = await one(
      "insert into person (organization_id, first_name) values ($1, 'Other') returning id",
      [ORG],
    );
    const other = await one(
      "insert into partner (organization_id, program_id, person_id) values ($1, $2, $3) returning id",
      [ORG, programId, otherPerson],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'TAKEN')",
      [ORG, other],
    );
    const id = await submitPartnerApplication(ctx.db, ORG, apply());

    const taken = await asOwner().execute(APPROVE, {
      input: { applicationId: id, code: "taken" },
    });
    expect(errorCode(taken)).toBe("CODE_TAKEN");

    const bad = await asOwner().execute(APPROVE, {
      input: { applicationId: id, code: "no spaces" },
    });
    expect(errorCode(bad)).toBe("INVALID_CODE");

    const chosen = await asOwner().execute<{
      approvePartnerApplication: { code: string };
    }>(APPROVE, { input: { applicationId: id, code: "aud10" } });
    expect(chosen.data?.approvePartnerApplication.code).toBe("AUD10");
  });

  test("declining sends nothing and cannot then be approved", async () => {
    await seed();
    const id = await submitPartnerApplication(ctx.db, ORG, apply());

    const declined = await asOwner().execute<{
      declinePartnerApplication: { partnerApplication: { status: string } };
    }>(DECLINE, {
      input: { applicationId: id, note: "  New account, no audience \n" },
    });
    expect((await applications())[0]?.decline_note).toBe(
      "New account, no audience",
    );
    expect(
      declined.data?.declinePartnerApplication.partnerApplication.status,
    ).toBe("declined");
    expect(
      (await ctx.pool.query("select count(*)::int AS n from partner")).rows[0]
        ?.n,
    ).toBe(0);

    const approve = await asOwner().execute(APPROVE, {
      input: { applicationId: id },
    });
    expect(errorCode(approve)).toBe("APPLICATION_DECLINED");

    // Applying again after a decline opens a new application
    await submitPartnerApplication(ctx.db, ORG, apply());
    expect(
      (await applications()).map((a) => a.status as string).sort(),
    ).toEqual(["declined", "new"]);
  });

  test("a decline needs no note, and refuses one that is too long", async () => {
    await seed();
    const id = await submitPartnerApplication(ctx.db, ORG, apply());

    const long = await asOwner().execute(DECLINE, {
      input: { applicationId: id, note: "x".repeat(1001) },
    });
    expect(errorCode(long)).toBe("INVALID_NOTE");
    expect((await applications())[0]?.status).toBe("new");

    const blank = await asOwner().execute(DECLINE, {
      input: { applicationId: id, note: "   " },
    });
    expect(blank.errors).toBeUndefined();
    expect((await applications())[0]).toMatchObject({
      status: "declined",
      decline_note: null,
    });
  });

  test("only owners and admins review, and only their own workspace", async () => {
    await seed();
    const id = await submitPartnerApplication(ctx.db, ORG, apply());

    const byMember = await asMember().execute(APPROVE, {
      input: { applicationId: id },
    });
    expect(errorCode(byMember)).toBe("FORBIDDEN");

    const byStranger = await asOwner(OTHER_ORG).execute(DECLINE, {
      input: { applicationId: id },
    });
    expect(errorCode(byStranger)).toBe("FORBIDDEN");

    expect((await applications())[0]?.status).toBe("new");
  });

  test("members read applications; nobody creates or edits them directly", async () => {
    await seed();
    await submitPartnerApplication(ctx.db, ORG, apply());

    const read = await asMember().execute<{
      partnerApplications: { nodes: { email: string }[] };
    }>(`{ partnerApplications { nodes { email } } }`);
    expect(read.data?.partnerApplications.nodes).toEqual([
      { email: "audrey@example.com" },
    ]);

    const create = await asOwner().execute(
      `mutation { createPartnerApplication(input: { partnerApplication: { organizationId: "${ORG}", name: "X", email: "x@example.com" } }) { clientMutationId } }`,
    );
    expect(create.errors?.length).toBeGreaterThan(0);
  });

  test("codes named after someone, best first", () => {
    expect(codeCandidates("Audrey Hale", "a@example.com").slice(0, 4)).toEqual([
      "AUDREY",
      "AUDREYH",
      "AUDREYHALE",
      "AUDREY2",
    ]);
    expect(codeCandidates("Zoë", "z@example.com")[0]).toBe("ZOE");
    expect(codeCandidates("!!!", "jane.doe@example.com")[0]).toBe("JANEDOE");
  });
});
