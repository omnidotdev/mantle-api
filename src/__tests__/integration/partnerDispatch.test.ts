import { beforeEach, describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { setModule } from "lib/modules";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";
import type { HeraldEmail } from "lib/herald/client";

/**
 * Dispatch: an owner's one click sends a partner their Signet onboarding and
 * their welcome email (code and link) from the program's partner sender. On
 * an Etsy program a new code is held until the owner confirms it is live in
 * Etsy. Herald and Signet are mocks; every address is a placeholder
 */

const HERALD = "https://api.herald.omni.dev";
const SIGNET = "https://api.signet.test";
const ORG = "org-partner-dispatch";
const OTHER_ORG = "org-partner-dispatch-other";
const owner = {
  id: "gatekeeper-user-dispatch-owner",
  email: "owner@matterforge.test",
  name: "Brian",
};
const member = { id: "gatekeeper-user-dispatch-member", email: "m@matterforge.test" };

const TERMS =
  "Agreement between MatterForge LLC and [PARTNER NAME] from [START DATE]. Code [CODE], [10]% off.\n";

const DISPATCH = /* GraphQL */ `
  mutation ($input: DispatchPartnerInput!) {
    dispatchPartner(input: $input) {
      dispatch { status code welcomeSent onboardingSent }
      partner { welcomeSentOn onboardingDocumentId }
    }
  }
`;

const CONFIRM = /* GraphQL */ `
  mutation ($input: ConfirmEtsyCouponInput!) {
    confirmEtsyCoupon(input: $input) {
      referralCode { code etsyCouponPending }
      dispatch { status welcomeSent onboardingSent }
    }
  }
`;

type Dispatch = {
  status: string;
  code: string;
  welcomeSent: boolean;
  onboardingSent: boolean;
};

const errorCode = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

/** A Herald with these verified domains, keeping each email sent */
const mockHerald = (domains = ["matterforge.test"]) => {
  const sent: HeraldEmail[] = [];
  mswServer.use(
    http.post(`${HERALD}/graphql`, async ({ request }) => {
      const { query, variables } = (await request.json()) as {
        query: string;
        variables?: { input?: HeraldEmail };
      };
      if (query.includes("sendMessage")) {
        sent.push(variables!.input!);
        return HttpResponse.json({
          data: { sendMessage: { messageId: `msg-${sent.length}` } },
        });
      }
      return HttpResponse.json({
        data: {
          sendingDomains: {
            nodes: domains.map((domain) => ({ domain, verified: true })),
          },
        },
      });
    }),
  );
  return sent;
};

/** A Signet that accepts every send, keeping each one */
const mockSignet = (status = 201) => {
  const calls: Record<string, unknown>[] = [];
  mswServer.use(
    http.post(`${SIGNET}/api/templates/:id/send`, async ({ request }) => {
      calls.push((await request.json()) as Record<string, unknown>);
      return status === 201
        ? HttpResponse.json(
            {
              ok: true,
              documentId: `doc-${calls.length}`,
              status: "sent",
              documentUrl: `https://signet.test/documents/doc-${calls.length}`,
            },
            { status: 201 },
          )
        : HttpResponse.json({ ok: false, error: "down" }, { status });
    }),
  );
  return calls;
};

describe("dispatchPartner", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  let programId: string;
  let partnerId: string;

  /** Partners on, Herald connected, an Etsy program sending from partners@, and Audrey (no code yet) */
  beforeEach(async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await ctx.pool.query(
      "update organization_settings set email = 'hello@matterforge.test', company_name = 'MatterForge LLC' where organization_id = $1",
      [ORG],
    );
    await ctx.pool.query(
      `insert into channel_connection (organization_id, provider, status, credentials)
       values ($1, 'herald', 'active', $2)`,
      [ORG, JSON.stringify({ apiKey: "hk_dispatch" })],
    );
    programId = await one(
      `insert into partner_program (organization_id, name, terms, etsy_shop, partner_sender_email, hold_days, minimum_payout)
       values ($1, 'MatterForge Partners', $2, 'MatterForgeCo', 'partners@matterforge.test', 30, 25) returning id`,
      [ORG, TERMS],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.10)",
      [ORG, programId],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Audrey', 'Hale', $2) returning id",
      [ORG, ["audrey@example.com"]],
    );
    partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-12-01') returning id",
      [ORG, programId, personId],
    );
  });

  const dispatch = () =>
    asOwner().execute<{
      dispatchPartner: {
        dispatch: Dispatch;
        partner: { welcomeSentOn: string | null; onboardingDocumentId: string | null };
      };
    }>(DISPATCH, { input: { partnerId } });

  const codeRow = async () =>
    (
      await ctx.pool.query(
        "select id, code, etsy_coupon_pending from referral_code where partner_id = $1",
        [partnerId],
      )
    ).rows[0] as { id: string; code: string; etsy_coupon_pending: boolean };

  test("an Etsy partner without a live code is held: nothing is sent", async () => {
    const sent = mockHerald();
    const signet = mockSignet();

    const result = await dispatch();
    expect(result.errors).toBeUndefined();
    expect(result.data?.dispatchPartner.dispatch).toEqual({
      status: "held",
      code: "AUDREY",
      welcomeSent: false,
      onboardingSent: false,
    });
    expect(sent).toHaveLength(0);
    expect(signet).toHaveLength(0);
    expect(await codeRow()).toMatchObject({
      code: "AUDREY",
      etsy_coupon_pending: true,
    });

    const [held] = (
      await ctx.pool.query("select dispatch_held_on from partner where id = $1", [
        partnerId,
      ])
    ).rows;
    expect(held?.dispatch_held_on).not.toBeNull();
  });

  test("confirming the code without asking sends nothing", async () => {
    const sent = mockHerald();
    const signet = mockSignet();
    await dispatch();
    const { id } = await codeRow();

    const result = await asOwner().execute<{
      confirmEtsyCoupon: {
        referralCode: { etsyCouponPending: boolean };
        dispatch: Dispatch | null;
      };
    }>(CONFIRM, { input: { referralCodeId: id } });

    expect(result.errors).toBeUndefined();
    expect(result.data?.confirmEtsyCoupon.referralCode.etsyCouponPending).toBe(
      false,
    );
    expect(result.data?.confirmEtsyCoupon.dispatch).toBeNull();
    expect(sent).toHaveLength(0);
    expect(signet).toHaveLength(0);
  });

  test("confirming the code with dispatch sends the held welcome and onboarding", async () => {
    const sent = mockHerald();
    const signet = mockSignet();
    await dispatch();
    const { id } = await codeRow();

    const result = await asOwner().execute<{
      confirmEtsyCoupon: { dispatch: Dispatch };
    }>(CONFIRM, { input: { referralCodeId: id, dispatch: true } });

    expect(result.errors).toBeUndefined();
    expect(result.data?.confirmEtsyCoupon.dispatch).toEqual({
      status: "sent",
      welcomeSent: true,
      onboardingSent: true,
    } as Dispatch);
    expect(signet).toHaveLength(1);
    expect(sent).toHaveLength(1);

    const [welcome] = sent;
    expect(welcome!.to).toBe("audrey@example.com");
    expect(welcome!.from).toBe('"MatterForge" <partners@matterforge.test>');
    expect(welcome!.replyTo).toBe("partners@matterforge.test");
    expect(welcome!.subject).toBe(
      "Welcome to the MatterForge partner program",
    );
    expect(welcome!.text).toContain("Hi Audrey,");
    expect(welcome!.text).toContain(
      "Your code is AUDREY. It gets your audience 10% off",
    );
    expect(welcome!.text).toContain("you earn 10% on every order that uses it");
    expect(welcome!.text).toContain(
      "https://matterforgeco.etsy.com?coupon=AUDREY",
    );
    expect(welcome!.text).toContain("once your balance hits $25");
    expect(welcome!.text).toContain("after a 30-day window for returns");
    expect(welcome!.text).toContain("Brian\nMatterForge");
    expect(welcome!.html).toContain(
      '<a href="https://matterforgeco.etsy.com?coupon=AUDREY">',
    );
    expect(welcome!.text).not.toMatch(/\[[A-Z ]+\]/);

    const [partner] = (
      await ctx.pool.query(
        "select welcome_sent_on, dispatch_held_on, onboarding_document_id from partner where id = $1",
        [partnerId],
      )
    ).rows;
    expect(partner?.welcome_sent_on).not.toBeNull();
    expect(partner?.dispatch_held_on).toBeNull();
    expect(partner?.onboarding_document_id).toBe("doc-1");
  });

  test("a live code dispatches at once, once", async () => {
    const sent = mockHerald();
    const signet = mockSignet();
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );

    const result = await dispatch();
    expect(result.errors).toBeUndefined();
    expect(result.data?.dispatchPartner.dispatch).toEqual({
      status: "sent",
      code: "AUD10",
      welcomeSent: true,
      onboardingSent: true,
    });
    expect(sent).toHaveLength(1);
    expect(signet).toHaveLength(1);

    const again = await dispatch();
    expect(errorCode(again)).toBe("ALREADY_DISPATCHED");
    expect(sent).toHaveLength(1);
    expect(signet).toHaveLength(1);
  });

  test("the program's own welcome is used, and its blanks must be fillable", async () => {
    const sent = mockHerald();
    mockSignet();
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "update partner_program set welcome_subject = 'You are in, [NAME]', welcome_message = 'Code [CODE]. [UNKNOWN] stays. Free pieces too.' where id = $1",
      [programId],
    );

    const result = await dispatch();
    expect(result.errors).toBeUndefined();
    expect(sent[0]!.subject).toBe("You are in, Audrey");
    expect(sent[0]!.text).toBe("Code AUD10. [UNKNOWN] stays. Free pieces too.\n");
  });

  test("a middle name joins the full name and the signer, never the greeting", async () => {
    const sent = mockHerald();
    const signet = mockSignet();
    await ctx.pool.query(
      "update person set middle_name = 'Lorea' where id = (select person_id from partner where id = $1)",
      [partnerId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "update partner_program set welcome_subject = 'You are in, [NAME]', welcome_message = 'Agreement for [FULL NAME].' where id = $1",
      [programId],
    );

    const result = await dispatch();
    expect(result.errors).toBeUndefined();
    expect(sent[0]!.subject).toBe("You are in, Audrey");
    expect(sent[0]!.text).toBe("Agreement for Audrey Lorea Hale.\n");
    expect(signet[0]!.signers).toEqual([
      { name: "Audrey Lorea Hale", email: "audrey@example.com" },
    ]);
  });

  test("a welcome with a blank nothing fills is refused before anything is sent", async () => {
    const sent = mockHerald();
    const signet = mockSignet();
    await ctx.pool.query(
      "update partner_program set etsy_shop = null, welcome_message = 'Your link: [LINK]' where id = $1",
      [programId],
    );

    const result = await dispatch();
    expect(errorCode(result)).toBe("WELCOME_INCOMPLETE");
    expect(sent).toHaveLength(0);
    expect(signet).toHaveLength(0);
  });

  test("a Halo program's welcome links to its storefront with the code", async () => {
    const sent = mockHerald();
    mockSignet();
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "update partner_program set etsy_shop = null, halo_store_id = gen_random_uuid(), halo_store_url = 'https://aerialbiotechnics.com', welcome_message = 'Your link: [LINK]' where id = $1",
      [programId],
    );

    const result = await dispatch();
    expect(result.errors).toBeUndefined();
    expect(sent[0]!.text).toBe(
      "Your link: https://aerialbiotechnics.com/?code=aud10\n",
    );
  });

  test("a Halo program's welcome links to its storefront even with a link site", async () => {
    const sent = mockHerald();
    mockSignet();
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "update partner_program set etsy_shop = null, link_site = 'https://omni.dev', halo_store_id = gen_random_uuid(), halo_store_url = 'https://aerialbiotechnics.com', welcome_message = 'Your link: [LINK]' where id = $1",
      [programId],
    );

    const result = await dispatch();
    expect(result.errors).toBeUndefined();
    expect(sent[0]!.text).toBe(
      "Your link: https://aerialbiotechnics.com/?code=aud10\n",
    );
  });

  test("no verified sender: refused before anything is sent", async () => {
    const sent = mockHerald(["other.test"]);
    const signet = mockSignet();
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );

    const result = await dispatch();
    expect(errorCode(result)).toBe("SENDER_UNAVAILABLE");
    expect(sent).toHaveLength(0);
    expect(signet).toHaveLength(0);
  });

  test("Signet refusing the onboarding sends no welcome", async () => {
    const sent = mockHerald();
    mockSignet(503);
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );

    const result = await dispatch();
    expect(errorCode(result)).toBe("SIGNET_UNAVAILABLE");
    expect(sent).toHaveLength(0);
  });

  test("onboarding sent earlier: dispatch sends only the welcome", async () => {
    const sent = mockHerald();
    const signet = mockSignet();
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUD10')",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "update partner set onboarding_document_id = 'doc-earlier', onboarding_sent_on = current_date where id = $1",
      [partnerId],
    );

    const result = await dispatch();
    expect(result.data?.dispatchPartner.dispatch).toMatchObject({
      status: "sent",
      welcomeSent: true,
      onboardingSent: false,
    });
    expect(sent).toHaveLength(1);
    expect(signet).toHaveLength(0);
  });

  test("paused partners, members and other workspaces cannot dispatch", async () => {
    mockHerald();
    const signet = mockSignet();

    const byMember = await ctx
      .graphqlAs(member, [ORG], ["member"])
      .execute(DISPATCH, { input: { partnerId } });
    expect(errorCode(byMember)).toBe("FORBIDDEN");

    const byStranger = await ctx
      .graphqlAs(owner, [OTHER_ORG])
      .execute(DISPATCH, { input: { partnerId } });
    expect(errorCode(byStranger)).toBe("FORBIDDEN");

    await ctx.pool.query(
      "update partner set status = 'paused', paused_on = current_date, pause_reason = 'Checking a post' where id = $1",
      [partnerId],
    );
    const paused = await dispatch();
    expect(errorCode(paused)).toBe("PARTNER_INACTIVE");
    expect(signet).toHaveLength(0);
  });

  test("the default welcome and its blanks are readable", async () => {
    const result = await asOwner().execute<{
      defaultPartnerWelcome: { subject: string; message: string; blanks: string[] };
    }>(`{ defaultPartnerWelcome { subject message blanks } }`);

    expect(result.data?.defaultPartnerWelcome.subject).toBe(
      "Welcome to the [BRAND] partner program",
    );
    expect(result.data?.defaultPartnerWelcome.message).toContain("[CODE]");
    expect(result.data?.defaultPartnerWelcome.blanks).toContain("[LINK]");
  });
});
