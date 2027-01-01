import { beforeEach, describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import { approvePartnerApplication } from "lib/partners/applications";
import { signInWithProvenEmail } from "lib/partners/portal";
import { handlePortal } from "lib/partners/portalRoutes";
import { setupTestContext } from "test/setup/testContext";

import type { dbPool } from "lib/db/db";
import type { OmniSignIn } from "lib/partners/omniSignIn";

/** Every name, address and code is a placeholder */
const BRAND = "org-offer-brand";
const OMNI = "org-offer-omni";
const HOME = "https://omni-partners.example.com";

const DETAILS = {
  name: "Ann Marie Example",
  code: "annmakes",
  channels: "https://video.example.com/@ann",
  eligible: "yes",
  payable: "yes",
};

describe("Omni's own program, offered to other brands' partners", () => {
  const ctx = setupTestContext();
  const db = () => ctx.db as unknown as typeof dbPool;
  const one = async (text: string, values: unknown[] = []) =>
    (await ctx.pool.query(text, values)).rows[0];

  let brandProgram: string;
  let omniProgram: string;
  let signedInAs: string | null;
  const omni: OmniSignIn = {
    clientId: "client",
    issuer: "https://id.example.com",
    identify: async () => ({ email: signedInAs }),
  };

  const seedPartner = async (org: string, program: string) => {
    const person = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Ann', 'Example', $2) returning id",
      [org, ["Ann@example.com"]],
    );
    const partner = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, payout_method, agreement_signed_on) values ($1, $2, $3, current_date - 90, 'Zelle', current_date - 80) returning id",
      [org, program, person.id],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'ANN')",
      [org, partner.id],
    );
    return partner.id as string;
  };

  beforeEach(async () => {
    signedInAs = "ann@example.com";
    for (const [org, name] of [
      [BRAND, "Example Goods LLC"],
      [OMNI, "Example Software LLC"],
    ]) {
      await ctx.pool.query(
        "insert into organization_settings (organization_id, company_name) values ($1, $2)",
        [org, name],
      );
      await setModule(db(), org!, "partners", true);
    }
    brandProgram = (
      await one(
        "insert into partner_program (organization_id, name) values ($1, 'Partners') returning id",
        [BRAND],
      )
    ).id;
    omniProgram = (
      await one(
        "insert into partner_program (organization_id, name, recurring_months) values ($1, 'Partners', 12) returning id",
        [OMNI],
      )
    ).id;
    for (const [org, program] of [
      [BRAND, brandProgram],
      [OMNI, omniProgram],
    ])
      await ctx.pool.query(
        "insert into commission_rule (organization_id, program_id, kind, rate, effective_on) values ($1, $2, 'percent', 0.1, current_date - 100)",
        [org, program],
      );
    const ann = await seedPartner(BRAND, brandProgram);
    const conversion = await one(
      "insert into conversion (organization_id, program_id, partner_id, code, external_order_id, occurred_on, base_amount, currency, state) values ($1, $2, $3, 'ANN', 'order-1', current_date - 2, 20, 'USD', 'counted') returning id",
      [BRAND, brandProgram, ann],
    );
    await ctx.pool.query(
      "insert into commission (organization_id, conversion_id, partner_id, amount, rate, currency, hold_until) values ($1, $2, $3, 2, 0.1, 'USD', current_date + 28)",
      [BRAND, conversion.id, ann],
    );
  });

  const call = (
    program: string,
    path: string,
    cookie = "",
    form?: Record<string, string>,
    omniOrganizationId: string | null = OMNI,
  ) =>
    handlePortal(
      new Request(`http://partners.example.com${path}`, {
        method: form ? "POST" : "GET",
        headers: {
          cookie,
          ...(form ? { origin: "https://partners.example.com" } : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
      }),
      "partners.example.com",
      program,
      db(),
      {
        omni,
        omniOrganizationId,
        urlOf: (id) => (id === omniProgram ? HOME : null),
      },
    );

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .filter((c) => !c.endsWith("="))
      .join("; ");

  const dashboardOf = async (program: string, org?: string | null) => {
    const token = await signInWithProvenEmail(db(), program, "ann@example.com");
    return (
      await call(program, "/", `__Host-partner=${token!}`, undefined, org)
    ).text();
  };

  /** Sign in from Omni's apply page */
  const signIn = async () => {
    const login = await call(omniProgram, "/login?invite=apply");
    const state = new URL(login.headers.get("location")!).searchParams.get(
      "state",
    );
    return call(
      omniProgram,
      `/callback?code=c&state=${state}`,
      cookiesOf(login),
    );
  };

  const applications = async () =>
    (await ctx.pool.query("select * from partner_application")).rows;

  test("the card says what the program pays today", async () => {
    const page = await dashboardOf(brandProgram);
    expect(page).toContain("Partner With Omni Too");
    expect(page).toContain(`href="${HOME}/apply"`);
    expect(page).toContain("earn 10% of what people");
    expect(page).toContain("first 12 months");

    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, kind, rate, effective_on) values ($1, $2, 'percent', 0.15, current_date - 1)",
      [OMNI, omniProgram],
    );
    expect(await dashboardOf(brandProgram)).toContain("earn 15% of");
  });

  test("the card stays off Omni's dashboard and off when there is no program", async () => {
    const card = "Partner With Omni Too";
    expect(await dashboardOf(brandProgram)).toContain(card);
    expect(await dashboardOf(brandProgram, null)).not.toContain(card);
    await ctx.pool.query(
      "update partner_program set status = 'paused' where id = $1",
      [omniProgram],
    );
    expect(await dashboardOf(brandProgram)).not.toContain(card);
    await ctx.pool.query(
      "update partner_program set status = 'active' where id = $1",
      [omniProgram],
    );
    await seedPartner(OMNI, omniProgram);
    expect(await dashboardOf(omniProgram)).not.toContain(card);
    // Already a partner of both
    expect(await dashboardOf(brandProgram)).not.toContain(card);
  });

  test("they apply, wait for review, and are approved with their details", async () => {
    const intro = await (await call(omniProgram, "/apply")).text();
    expect(intro).toContain("/login?invite=apply");
    expect(intro).toContain("earn 10%");

    const back = await signIn();
    expect(back.headers.get("location")).toBe("/apply");
    const cookie = cookiesOf(back);
    const form = await (await call(omniProgram, "/apply", cookie)).text();
    expect(form).toContain('action="/apply"');
    expect(form).toContain('name="channels"');
    // Nothing known about them elsewhere is filled in
    expect(form).not.toContain("Ann");

    expect(
      (await call(omniProgram, "/apply", cookie, DETAILS)).status,
    ).toBe(303);
    const sent = await applications();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      organization_id: OMNI,
      program_id: omniProgram,
      status: "new",
      name: "Ann Marie Example",
      email: "ann@example.com",
      wanted_code: "ANNMAKES",
      payout_method: "Zelle",
      channels: [DETAILS.channels],
      expires_at: null,
      review_notified_at: null,
    });
    expect(sent[0].confirmed_at).not.toBeNull();

    // Sending it again changes nothing, and the card is gone
    await call(omniProgram, "/apply", cookie, { ...DETAILS, code: "other" });
    expect((await applications())[0].wanted_code).toBe("ANNMAKES");
    expect(await (await call(omniProgram, "/apply", cookie)).text()).toContain(
      "We Got It",
    );
    expect(await dashboardOf(brandProgram)).not.toContain(
      "Partner With Omni Too",
    );

    const { code } = await approvePartnerApplication(
      db(),
      { organizationId: OMNI, applicationId: sent[0].id, reviewer: "owner" },
      { emitPartnerCreated: () => {} },
    );
    expect(code).toBe("ANNMAKES");
    expect((await signIn()).headers.get("location")).toBe("/");
  });

  test("takes nothing without a proven address or with details missing", async () => {
    await call(omniProgram, "/apply", "", DETAILS);
    signedInAs = null;
    expect((await signIn()).status).toBe(403);
    signedInAs = "ann@example.com";
    const cookie = cookiesOf(await signIn());
    for (const change of [
      { name: "Ann" },
      { code: "a b" },
      { channels: " " },
      { channels: "x".repeat(301) },
      { eligible: "" },
      { payable: "" },
    ]) {
      const res = await call(omniProgram, "/apply", cookie, {
        ...DETAILS,
        ...change,
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('role="alert"');
    }
    expect(await applications()).toHaveLength(0);
  });

  test("only Omni's own program takes applications", async () => {
    expect((await call(brandProgram, "/apply")).status).toBe(404);
    const cookie = cookiesOf(await signIn());
    expect(
      (await call(brandProgram, "/apply", cookie, DETAILS)).status,
    ).toBe(404);
    expect(await applications()).toHaveLength(0);
  });

  test("an application from the website is replaced by the proven one", async () => {
    await ctx.pool.query(
      "insert into partner_application (organization_id, program_id, name, email) values ($1, $2, 'Someone Else', 'ann@example.com')",
      [OMNI, omniProgram],
    );
    await call(omniProgram, "/apply", cookiesOf(await signIn()), DETAILS);
    const sent = await applications();
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe("Ann Marie Example");
  });
});
