import { beforeEach, describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import {
  approvePartnerApplication,
  submitPartnerApplication,
} from "lib/partners/applications";
import { joinPass, joinPassEmail } from "lib/partners/invites";
import { handlePortal } from "lib/partners/portalRoutes";
import { setupTestContext } from "test/setup/testContext";

import type { dbPool } from "lib/db/db";
import type { OmniSignIn } from "lib/partners/omniSignIn";

/** Every name, address and code is a placeholder */
const ORG = "org-partner-invites";
const OTHER_ORG = "org-partner-invites-other";
const HOST = "partners.example.com";
const owner = { id: "user-invites-owner", name: "Owner" };

const INVITE = /* GraphQL */ `
  mutation ($input: InvitePartnerInput!) {
    invitePartner(input: $input) { partnerApplication { rowId status } }
  }
`;

const DETAILS = {
  name: "Ann Marie Example",
  code: "annmakes",
  eligible: "yes",
  payable: "yes",
};

describe("partner invites", () => {
  const ctx = setupTestContext();
  const db = () => ctx.db as unknown as typeof dbPool;
  const one = async (text: string, values: unknown[] = []) =>
    (await ctx.pool.query(text, values)).rows[0];

  let programId: string;
  let signedInAs: string | null;
  const omni: OmniSignIn = {
    clientId: "client",
    issuer: "https://id.example.com",
    identify: async () => ({ email: signedInAs }),
  };

  beforeEach(async () => {
    signedInAs = "ann@example.com";
    await ctx.pool.query(
      "insert into organization_settings (organization_id, company_name) values ($1, 'Example Goods LLC')",
      [ORG],
    );
    await setModule(db(), ORG, "partners", true);
    programId = (
      await one(
        "insert into partner_program (organization_id, name, etsy_shop) values ($1, 'Partners', 'examplegoods') returning id",
        [ORG],
      )
    ).id;
  });

  const invite = async (
    input: Record<string, unknown> = {},
    role = "owner",
    org = ORG,
  ) =>
    ctx
      .graphqlAs(owner, [org], [role])
      .execute<{
        invitePartner: { partnerApplication: { rowId: string } };
      }>(INVITE, {
        input: {
          organizationId: ORG,
          programId,
          name: "Ann Example",
          email: "Ann@Example.com",
          payoutMethod: "Zelle",
          ...input,
        },
      });
  const invited = async (input = {}) => {
    const result = await invite(input);
    expect(result.errors).toBeUndefined();
    return result.data!.invitePartner.partnerApplication.rowId;
  };

  const call = (
    path: string,
    cookie = "",
    form?: Record<string, string>,
    origin = `https://${HOST}`,
  ) =>
    handlePortal(
      new Request(`http://${HOST}${path}`, {
        method: form ? "POST" : "GET",
        headers: { cookie, ...(form ? { origin } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
      }),
      HOST,
      programId,
      db(),
      { omni },
    );

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .filter((c) => !c.endsWith("="))
      .join("; ");

  /** Sign in, from an invite's link or from the front page */
  const signIn = async (id?: string) => {
    const login = await call(id ? `/login?invite=${id}` : "/login");
    const state = new URL(login.headers.get("location")!).searchParams.get(
      "state",
    );
    return call(`/callback?code=c&state=${state}`, cookiesOf(login));
  };

  const application = (id: string) =>
    one("select * from partner_application where id = $1", [id]);

  const approve = (applicationId: string, code?: string) =>
    approvePartnerApplication(
      db(),
      { organizationId: ORG, applicationId, reviewer: owner.id, code },
      { emitPartnerCreated: () => {} },
    );

  test("only an owner or admin of the workspace invites", async () => {
    expect((await invite({}, "member")).errors).toBeDefined();
    expect((await invite({}, "owner", OTHER_ORG)).errors).toBeDefined();
    expect((await invite({ email: "nope" })).errors).toBeDefined();
    expect((await one("select count(*)::int as n from partner_application")).n).toBe(0);
  });

  test("the link says nothing about the invite until they sign in", async () => {
    const id = await invited();
    const body = await (await call(`/join/${id}`)).text();
    expect(body).toContain(`/login?invite=${id}`);
    expect(body).toContain("<h1>Join the Example Goods Partner Program</h1>");
    expect(body).not.toContain("Ann");
    expect(body).not.toContain("ann@example.com");

    // Nor does a form sent without signing in do anything
    await call(`/join/${id}`, "", DETAILS);
    expect((await application(id)).status).toBe("invited");
  });

  test("they sign in, send their details, and are approved with them", async () => {
    const id = await invited();
    await expect(approve(id)).rejects.toThrow("haven't sent their details");

    const back = await signIn(id);
    expect(back.headers.get("location")).toBe(`/join/${id}`);
    const cookie = cookiesOf(back);
    const page = await (await call(`/join/${id}`, cookie)).text();
    expect(page).toContain('value="Ann Example"');
    expect(page).toContain("You can pay me by Zelle.");

    expect((await call(`/join/${id}`, cookie, DETAILS)).status).toBe(303);
    expect(await application(id)).toMatchObject({
      status: "new",
      name: "Ann Marie Example",
      email: "ann@example.com",
      invited_email: null,
      wanted_code: "ANNMAKES",
    });
    expect(await (await call(`/join/${id}`)).text()).toContain("We Got It");

    const { partnerId, code } = await approve(id);
    expect(code).toBe("ANNMAKES");
    expect(
      await one(
        "select p.payout_method, p.welcome_sent_on, pe.first_name, pe.last_name, pe.emails from partner p join person pe on pe.id = p.person_id where p.id = $1",
        [partnerId],
      ),
    ).toEqual({
      payout_method: "Zelle",
      welcome_sent_on: null,
      first_name: "Ann",
      last_name: "Marie Example",
      emails: ["ann@example.com"],
    });
    // Now a partner, so signing in opens their dashboard
    expect((await signIn(id)).headers.get("location")).toBe("/");
  });

  test("refuses missing details and keeps what they typed", async () => {
    const id = await invited();
    const cookie = cookiesOf(await signIn(id));
    for (const change of [
      { name: "Ann" },
      { code: "a b" },
      { eligible: "" },
      { payable: "" },
    ]) {
      const res = await call(`/join/${id}`, cookie, { ...DETAILS, ...change });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('role="alert"');
    }
    const other = await call(`/join/${id}`, cookie, DETAILS, "https://evil.example");
    expect(other.status).toBe(403);
    expect((await application(id)).status).toBe("invited");
  });

  test("never says who holds a code that is taken", async () => {
    const first = await invited({ name: "Bob B", email: "bob@example.com" });
    signedInAs = "bob@example.com";
    await call(`/join/${first}`, cookiesOf(await signIn(first)), {
      ...DETAILS,
      name: "Bob Example",
    });
    await approve(first);

    signedInAs = "ann@example.com";
    const id = await invited();
    const res = await call(`/join/${id}`, cookiesOf(await signIn(id)), DETAILS);
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("isn&#39;t available");
    expect(body).not.toContain("another partner");
  });

  test("a different account is shown to the owner, never joined silently", async () => {
    const id = await invited();
    signedInAs = "other@example.com";
    const cookie = cookiesOf(await signIn(id));
    const page = await (await call(`/join/${id}`, cookie)).text();
    expect(page).toContain("isn't the email we invited");
    expect(page).not.toContain("ann@example.com");
    expect(page).not.toContain("Ann Example");
    await call(`/join/${id}`, cookie, DETAILS);
    expect(await application(id)).toMatchObject({
      email: "other@example.com",
      invited_email: "ann@example.com",
      partner_id: null,
    });
  });

  test("an unproven address or a stranger without the link gets nowhere", async () => {
    const id = await invited();
    signedInAs = null;
    expect((await signIn(id)).status).toBe(403);
    signedInAs = "stranger@example.com";
    expect((await signIn()).status).toBe(403);
    // The person invited finds it without the link
    signedInAs = "ann@example.com";
    expect((await signIn()).headers.get("location")).toBe(`/join/${id}`);
  });

  test("closes when it expires or is cancelled, and inviting again renews it", async () => {
    const id = await invited();
    const cookie = cookiesOf(await signIn(id));
    await ctx.pool.query(
      "update partner_application set expires_at = now() - interval '1 minute'",
    );
    expect((await call(`/join/${id}`, cookie)).status).toBe(404);
    expect((await call(`/join/${id}`, cookie, DETAILS)).status).toBe(404);

    expect(await invited()).toBe(id);
    expect((await call(`/join/${id}`, cookie)).status).toBe(200);

    await ctx.pool.query("delete from partner_application");
    expect((await call(`/join/${id}`, cookie)).status).toBe(404);
  });

  test("an application becomes an invite, and the site's form can't undo it", async () => {
    const applied = { name: "Ann E", email: "ann@example.com" };
    const id = await submitPartnerApplication(db(), ORG, applied);
    // An application nobody proved has no page
    expect((await call(`/join/${id}`)).status).toBe(404);
    expect(await invited()).toBe(id);

    const spoof = { name: "Someone Else", email: "ann@example.com" };
    expect(await submitPartnerApplication(db(), ORG, spoof)).toBe(id);
    await call(`/join/${id}`, cookiesOf(await signIn(id)), DETAILS);
    expect(await submitPartnerApplication(db(), ORG, spoof)).toBe(id);
    expect(await application(id)).toMatchObject({
      status: "new",
      name: "Ann Marie Example",
    });
    expect((await invite()).errors?.[0]?.message).toContain("already sent");
  });

  test("a contact they already have takes the proven address first", async () => {
    await ctx.pool.query(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Annie', 'E', $2)",
      [ORG, ["old@example.com", "Ann@example.com"]],
    );
    const id = await invited();
    await call(`/join/${id}`, cookiesOf(await signIn(id)), DETAILS);
    await approve(id);
    expect(
      await one("select first_name, last_name, emails from person"),
    ).toEqual({
      first_name: "Ann",
      last_name: "Marie Example",
      emails: ["ann@example.com", "old@example.com"],
    });
    expect((await invite()).errors?.[0]?.message).toContain("already in");
  });

  test("a pass proves one address, for one invite, for half an hour", () => {
    const id = crypto.randomUUID();
    const pass = joinPass(id, "ann@example.com", 0);
    expect(joinPassEmail(pass, id, 1)).toBe("ann@example.com");
    expect(joinPassEmail(pass, crypto.randomUUID(), 1)).toBeNull();
    expect(joinPassEmail(pass, id, 30 * 60_000)).toBeNull();
    const [, signature] = pass.split(".");
    const forged = Buffer.from(
      JSON.stringify([id, "evil@example.com", 9e15]),
    ).toString("base64url");
    expect(joinPassEmail(`${forged}.${signature}`, id, 1)).toBeNull();
  });
});
