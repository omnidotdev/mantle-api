import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";

import { setModule } from "lib/modules";
import { confirmEtsyCoupon } from "lib/partners/dispatch";
import {
  buildGuide,
  guideFileName,
  guidePageLink,
  loadGuideFacts,
  splitLinks,
} from "lib/partners/guide";
import { guidePdf } from "lib/partners/guidePdf";
import partnerPortalRoutes, {
  handlePortal,
  parsePortals,
} from "lib/partners/portalRoutes";
import { setupTestContext } from "test/setup/testContext";

import type { dbPool } from "lib/db/db";
import type { HeraldEmail } from "lib/herald/client";
import type { OmniIdentity, OmniSignIn } from "lib/partners/omniSignIn";

/** Every name, address and code is a placeholder */
const ORG = "org-partner-dashboard";
const OTHER_ORG = "org-partner-dashboard-other";
const HOST = "partners.example.com";
const owner = { id: "user-dashboard-owner", name: "Owner" };

const REVIEW = /* GraphQL */ `
  mutation ($input: ReviewPartnerCodeRequestInput!) {
    reviewPartnerCodeRequest(input: $input) { partnerId code pending }
  }
`;

describe("partner dashboard", () => {
  const ctx = setupTestContext();
  const db = () => ctx.db as unknown as typeof dbPool;
  const one = async (text: string, values: unknown[] = []) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  let sent: HeraldEmail[];
  let omni: OmniSignIn | null;
  let programId: string;
  let ann: string;
  let bob: string;
  let otherProgram: string;

  const seedPartner = async (
    org: string,
    program: string,
    first: string,
    code: string,
  ) => {
    const person = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, $2, 'Example', $3) returning id",
      [org, first, [`${first.toLowerCase()}@example.com`]],
    );
    const partner = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, payout_method) values ($1, $2, $3, current_date - 90, 'Zelle') returning id",
      [org, program, person],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code, created_at) values ($1, $2, $3, now() - interval '9 days')",
      [org, partner, code],
    );
    return partner;
  };

  const seedSale = async (partner: string, order: string, amount: string) => {
    const conversion = await one(
      "insert into conversion (organization_id, program_id, partner_id, code, external_order_id, occurred_on, base_amount, currency, state) values ($1, $2, $3, 'CODE', $4, current_date - 2, $5, 'USD', 'counted') returning id",
      [ORG, programId, partner, order, amount],
    );
    await ctx.pool.query(
      "insert into commission (organization_id, conversion_id, partner_id, amount, rate, currency, hold_until) values ($1, $2, $3, $5::numeric * $4::numeric, $4, 'USD', current_date + 28)",
      [ORG, conversion, partner, "0.1000", amount],
    );
  };

  beforeEach(async () => {
    sent = [];
    omni = null;
    for (const org of [ORG, OTHER_ORG]) {
      await ctx.pool.query(
        "insert into organization_settings (organization_id, company_name, email) values ($1, 'Example Goods LLC', 'hello@example.com')",
        [org],
      );
      await setModule(db(), org, "partners", true);
    }
    programId = await one(
      "insert into partner_program (organization_id, name, etsy_shop, guide_site, guide_accent, guide_pages, partner_sender_email) values ($1, 'Partners', 'examplegoods', 'https://example.com', '#7c1f4c', E'All products | /products\nBad line', 'partners@example.com') returning id",
      [ORG],
    );
    otherProgram = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Other') returning id",
      [OTHER_ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, kind, rate, effective_on) values ($1, $2, 'percent', 0.1, current_date - 100)",
      [ORG, programId],
    );
    ann = await seedPartner(ORG, programId, "Ann", "ANN");
    bob = await seedPartner(ORG, programId, "Bob", "BOB");
  });

  const call = (
    path: string,
    init: { form?: Record<string, string>; cookie?: string; origin?: string } = {},
    program = programId,
  ) =>
    handlePortal(
      new Request(`http://${HOST}${path}`, {
        method: init.form ? "POST" : "GET",
        headers: {
          ...(init.cookie ? { cookie: init.cookie } : {}),
          ...(init.form ? { origin: init.origin ?? `https://${HOST}` } : {}),
        },
        body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      }),
      HOST,
      program,
      db(),
      {
        send: async (_key, email) => {
          sent.push(email);
        },
        omni,
        senderFor: async () => ({
          apiKey: "key",
          address: "partners@example.com",
          name: "Example Goods",
        }),
      },
    );

  const codeFor = async (email: string) => {
    const before = sent.length;
    await call("/sign-in", { form: { email } });
    for (let i = 0; i < 100 && sent.length === before; i++) await Bun.sleep(10);
    return sent[before]?.subject.slice(0, 6) ?? null;
  };

  const signIn = async (email: string) => {
    const res = await call("/verify", {
      form: { email, code: (await codeFor(email)) ?? "" },
    });
    expect(res.status).toBe(303);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  };

  test("signs in with an emailed code, once", async () => {
    const code = (await codeFor(" ANN@example.com "))!;
    expect(sent[0]!.to).toBe("ann@example.com");
    const form = { email: "ann@example.com", code };
    const ok = await call("/verify", { form });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("set-cookie")).toContain(
      "HttpOnly; Secure; SameSite=Lax",
    );
    expect((await call("/verify", { form })).status).toBe(400);
  });

  test("answers a stranger the same and emails nobody", async () => {
    const res = await call("/sign-in", { form: { email: "nobody@example.com" } });
    expect(res.status).toBe(200);
    await Bun.sleep(100);
    expect(sent).toHaveLength(0);
  });

  test("a code stops after five wrong guesses", async () => {
    const code = (await codeFor("ann@example.com"))!;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++)
      expect(
        (await call("/verify", { form: { email: "ann@example.com", code: wrong } }))
          .status,
      ).toBe(400);
    expect(
      (await call("/verify", { form: { email: "ann@example.com", code } })).status,
    ).toBe(400);
  });

  test("sends at most five codes an hour", async () => {
    for (let i = 0; i < 5; i++) await codeFor("ann@example.com");
    await call("/sign-in", { form: { email: "ann@example.com" } });
    await Bun.sleep(150);
    expect(sent).toHaveLength(5);
  });

  describe("with an Omni account", () => {
    let person: OmniIdentity;
    let exchanges: Parameters<OmniSignIn["identify"]>[0][];

    beforeEach(() => {
      person = { email: "ann@example.com" };
      exchanges = [];
      omni = {
        clientId: "client",
        issuer: "https://id.example.com",
        identify: async (input) => {
          exchanges.push(input);
          return person;
        },
      };
    });

    /** Start a sign-in; the request sent away and this browser's cookie */
    const start = async () => {
      const res = await call("/login");
      expect(res.status).toBe(303);
      return {
        to: new URL(res.headers.get("location")!),
        cookie: res.headers.get("set-cookie")!.split(";")[0]!,
      };
    };
    const comeBack = async (
      change: { state?: string; iss?: string; cookie?: string } = {},
      program = programId,
    ) => {
      const { to, cookie } = await start();
      const query = new URLSearchParams({
        code: "code-1",
        state: change.state ?? to.searchParams.get("state")!,
        iss: change.iss ?? "https://id.example.com",
      });
      return call(
        `/callback?${query}`,
        { cookie: change.cookie ?? cookie },
        program,
      );
    };

    test("sends the person to sign in, keeping the secrets here", async () => {
      expect(await (await call("/")).text()).toContain('href="/login"');
      const { to, cookie } = await start();
      expect(to.origin + to.pathname).toBe(
        "https://id.example.com/partner/sign-in",
      );
      expect(to.searchParams.get("redirect_uri")).toBe(
        `https://${HOST}/callback`,
      );
      const verifier = cookie.split(".")[2]!;
      expect(to.href).not.toContain(verifier);
      expect(to.searchParams.get("code_challenge")).toBe(
        new Bun.CryptoHasher("sha256").update(verifier).digest("base64url"),
      );
    });

    test("opens the dashboard of the partner with that email", async () => {
      const res = await comeBack();
      expect(res.status).toBe(303);
      const [session, login] = res.headers.getSetCookie();
      expect(login).toContain("__Host-partner-login=; Path=/; Max-Age=0");
      const body = await (
        await call("/", { cookie: session!.split(";")[0]! })
      ).text();
      expect(body).toContain("https://example.com/?partner=ann");
      expect(body).not.toContain("BOB");
      expect(exchanges[0]).toMatchObject({
        code: "code-1",
        redirectUri: `https://${HOST}/callback`,
      });
    });

    test("refuses an answer to a request this browser didn't start", async () => {
      for (const change of [
        { state: "x".repeat(43) },
        { iss: "https://evil.example" },
        { cookie: "a=b" },
      ]) {
        const res = await comeBack(change);
        expect(res.status).toBe(400);
        expect(res.headers.get("set-cookie")).not.toContain("__Host-partner=");
      }
      expect(exchanges).toHaveLength(0);
    });

    test("opens nothing for a stranger, an unproven email or another program", async () => {
      const refused = async (program = programId) => {
        const res = await comeBack({}, program);
        expect(res.status).toBe(403);
        expect(res.headers.get("set-cookie")).not.toContain("__Host-partner=");
        return res.text();
      };
      await refused(otherProgram);
      person = { email: "<b>x@example.com" };
      expect(await refused()).toContain("&lt;b&gt;x@example.com");
      person = { email: null };
      expect(await refused()).toContain("confirmed");
    });

    test("a failed exchange offers another try, and no detail", async () => {
      omni!.identify = async () => {
        throw new Error("secret detail");
      };
      const res = await comeBack();
      expect(res.status).toBe(400);
      const body = await res.text();
      expect(body).toContain("Try again");
      expect(body).not.toContain("secret detail");
    });

    test("the emailed code still works while this is new", async () => {
      expect(await (await call("/email-code")).text()).toContain("/sign-in");
      const cookie = await signIn("ann@example.com");
      expect(await (await call("/", { cookie })).text()).toContain("ann");
    });
  });

  test("refuses a form posted from another site", async () => {
    const cookie = await signIn("ann@example.com");
    const res = await call("/code", {
      form: { code: "EVIL" },
      cookie,
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
  });

  test("shows a partner their own sales and nobody else's", async () => {
    await seedSale(ann, "order-ann", "50.00");
    await seedSale(bob, "order-bob", "70.00");
    const cookie = await signIn("ann@example.com");
    const body = await (await call("/", { cookie })).text();
    expect(body).toContain("order-ann");
    expect(body).toContain("$5.00");
    expect(body).toContain("https://example.com/?partner=ann");
    expect(body).not.toContain("order-bob");
    expect(body).not.toContain("BOB");
  });

  test("a session only works on its own program, until it ends", async () => {
    const cookie = await signIn("ann@example.com");
    expect(await (await call("/", { cookie }, otherProgram)).text()).toContain(
      "Partner Sign In",
    );
    await call("/sign-out", { form: {}, cookie });
    expect(await (await call("/", { cookie })).text()).toContain(
      "Partner Sign In",
    );
    expect((await call("/guide.pdf")).status).toBe(303);
  });

  test("escapes what a partner types", async () => {
    const cookie = await signIn("ann@example.com");
    const body = await (
      await call(`/?page=${encodeURIComponent('"><script>x</script>')}`, {
        cookie,
      })
    ).text();
    expect(body).not.toContain("<script>x");
  });

  test("builds page links on the brand's own site only", () => {
    const link = (page: string) =>
      guidePageLink("https://example.com", "partner", "ANN", page);
    expect(link("https://example.com/products?q=fox")).toBe(
      "https://example.com/products?q=fox&partner=ann",
    );
    expect(link("example.com/a?partner=bob")).toBe(
      "https://example.com/a?partner=ann",
    );
    expect(link("https://evil.example/a")).toBeNull();
    expect(link("//evil.example/a")).toBe(
      "https://example.com/evil.example/a?partner=ann",
    );
  });

  test("a new code joins the old one, which keeps working", async () => {
    const cookie = await signIn("ann@example.com");
    expect(
      (await call("/code", { form: { code: "bob" }, cookie })).status,
    ).toBe(400);
    expect(
      (await call("/code", { form: { code: "annmakes" }, cookie })).status,
    ).toBe(303);
    const id = await one(
      "select id from partner_code_request where status = 'new'",
    );

    const member = await ctx
      .graphqlAs({ id: "m", name: "M" }, [ORG], ["member"])
      .execute(REVIEW, { input: { requestId: id, approve: true } });
    expect(member.errors).toBeDefined();
    const stranger = await ctx
      .graphqlAs(owner, [OTHER_ORG])
      .execute(REVIEW, { input: { requestId: id, approve: true } });
    expect(stranger.errors).toBeDefined();

    const reviewed = await ctx
      .graphqlAs(owner, [ORG])
      .execute<{ reviewPartnerCodeRequest: { code: string; pending: boolean } }>(
        REVIEW,
        { input: { requestId: id, approve: true } },
      );
    expect(reviewed.errors).toBeUndefined();
    expect(reviewed.data!.reviewPartnerCodeRequest).toMatchObject({
      code: "ANNMAKES",
      pending: true,
    });

    // The old code stays current until the new one is live in the shop
    expect((await loadGuideFacts(db(), ann))!.code).toBe("ANN");
    await confirmEtsyCoupon(db(), {
      organizationId: ORG,
      referralCodeId: await one(
        "select id from referral_code where code = 'ANNMAKES'",
      ),
      dispatch: false,
      owner: null,
    });
    const facts = (await loadGuideFacts(db(), ann))!;
    expect(facts.code).toBe("ANNMAKES");
    expect(facts.olderCodes).toEqual(["ANN"]);
  });

  test("the guide follows the program and the partner", async () => {
    const guide = async () =>
      buildGuide((await loadGuideFacts(db(), ann))!, `https://${HOST}`);
    const before = await guide();
    expect(before.intro).toContain("ANN");
    expect(before.intro).toContain("10%");
    expect(JSON.stringify(before)).toContain(
      "https://example.com/products?partner=ann",
    );
    expect(JSON.stringify(before)).toContain(
      '"label":"Straight to Etsy","url":"https://examplegoods.etsy.com?coupon=ANN"',
    );
    await ctx.pool.query("update partner_program set hold_days = 45");
    expect(JSON.stringify(await guide())).toContain("45 days");

    const facts = (await loadGuideFacts(db(), ann))!;
    const pdf = await guidePdf(before, facts);
    expect(Buffer.from(pdf.slice(0, 5)).toString()).toBe("%PDF-");
    // Names the built-in fonts cannot draw never break the PDF
    await guidePdf({ ...before, title: "Łukasz 日本 Guide" }, facts);
  });

  test("the guide is stamped with who it is for and its version", async () => {
    const facts = {
      ...(await loadGuideFacts(db(), ann))!,
      fullName: "Zoë Example",
      madeOn: "2026-12-29",
    };
    const guide = buildGuide(facts, `https://${HOST}`, "2026-12-29-7f3a9c");
    expect(guide.madeFor).toBe(
      "Made for Zoë Example. Version 2026-12-29-7f3a9c",
    );
    expect(guide.code).toBe("ANN");
    expect(guideFileName(facts, "2026-12-29-7f3a9c")).toBe(
      "example-goods-partner-guide-zoe-example-2026-12-29-7f3a9c.pdf",
    );

    // A guide made before the code is live still draws
    const none = { ...facts, code: null, link: null };
    await guidePdf(buildGuide(none, null), none);

    const cookie = await signIn("ann@example.com");
    const download = async () =>
      (await call("/guide.pdf", { cookie })).headers.get("content-disposition");
    // Locked until they sign
    expect((await call("/guide.pdf", { cookie })).status).toBe(303);
    await ctx.pool.query(
      "update partner set onboarding_partner_signed_on = current_date where id = $1",
      [ann],
    );
    const first = await download();
    expect(first).toMatch(
      /partner-guide-ann.*-\d{4}-\d{2}-\d{2}-[0-9a-f]{6}\.pdf/,
    );

    // Our countersignature is not a new guide, and neither is a second download
    await ctx.pool.query(
      "update partner set agreement_signed_on = current_date where id = $1",
      [ann],
    );
    expect(await download()).toBe(first);

    // New terms are, even on the same day
    await ctx.pool.query("update partner_program set hold_days = 45");
    expect(await download()).not.toBe(first);
  });

  test("links the addresses and products a guide names", () => {
    const inline = [
      { text: "example.com/?partner=ann", url: "https://example.com/a" },
      { text: "partners@example.com", url: "mailto:partners@example.com" },
      { text: "Signet", url: "https://signet.example" },
    ];
    const links = (text: string) =>
      splitLinks(text, inline).flatMap((part) => (part.url ? [part.text] : []));
    expect(links("Open example.com/?partner=ann once.")).toEqual([
      "example.com/?partner=ann",
    ]);
    expect(links("From Signet, or partners@example.com.")).toEqual([
      "Signet",
      "partners@example.com",
    ]);
    expect(links("Signetish x@example.com/?partner=ann")).toEqual([]);
  });

  test("the dashboard asks them to sign, then opens the guide", async () => {
    const cookie = await signIn("ann@example.com");
    const body = async () => (await call("/", { cookie })).text();
    const before = await body();
    expect(before).toContain("Before You Start");
    expect(before).toContain('<a href="https://signet.omni.dev">Signet</a>');
    expect(before).not.toContain("Getting Started");
    expect(before).not.toContain("/guide.pdf");
    expect(before).toContain(
      'href="https://www.ftc.gov/business-guidance/resources/disclosures-101-social-media-influencers"',
    );

    await ctx.pool.query(
      "update partner set onboarding_partner_signed_on = current_date where id = $1",
      [ann],
    );
    const signed = await body();
    expect(signed).not.toContain("Before You Start");
    expect(signed).toContain("Thanks for signing");
    expect(signed).toContain("Getting Started");
    expect(signed).toContain('href="/guide.pdf"');

    await ctx.pool.query(
      "update partner set agreement_signed_on = current_date where id = $1",
      [ann],
    );
    expect(await body()).not.toContain("Thanks for signing");

    await seedSale(ann, "1001", "20.00");
    const later = await body();
    expect(later).not.toContain("Getting Started");
    expect(later).toContain('href="/guide.pdf"');
  });

  test("a dashboard address reaches nothing else on the API", async () => {
    const app = new Elysia()
      .use(partnerPortalRoutes(parsePortals(`${HOST}=${programId},bad`), "key"))
      .get("/graphql", () => "api");
    const get = (host: string, path: string, headers = {}) =>
      app.handle(
        new Request(`http://${host}${path}`, { headers: { host, ...headers } }),
      );
    expect(await (await get("api.example.com", "/graphql")).text()).toBe("api");
    expect((await get(HOST, "/graphql")).status).toBe(404);
    expect((await get("api.example.com", "/internal/partner-portals")).status).toBe(401);
    expect(
      await (
        await get("api.example.com", "/internal/partner-portals", {
          authorization: "Bearer key",
        })
      ).json(),
    ).toEqual({ hosts: [HOST] });
  });
});
