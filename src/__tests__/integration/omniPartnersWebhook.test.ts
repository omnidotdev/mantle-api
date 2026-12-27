import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";

import { createIdpWebhook } from "lib/idp/idpWebhook";
import { resolveConversion } from "lib/partners/ledger";
import { createOmniPartnersWebhook } from "lib/partners/omniPartnersWebhook";
import { partnerStatements } from "lib/partners/payouts";
import { hashEmail } from "lib/partners/recurring";
import {
  pruneUnreferredInvoices,
  userIdSha256,
} from "lib/partners/unreferredStore";
import { setupTestContext } from "test/setup/testContext";

/**
 * Omni's own partner program: customers who sign up through a partner's link
 * (gatekeeper.user.referred) earn the partner a commission on each paid
 * invoice (aether.invoice.paid) inside the program's recurring window, and
 * refunds (aether.invoice.refunded) undo it
 */

const SECRET = "test-omni-partners-secret";
const ORG = "org-omni-partners";
const OTHER_ORG = "org-omni-partners-other";
const USER = "gatekeeper-user-referred";

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

// The CloudEvents envelope Vortex delivers (payloadMode "envelope")
const event = (type: string, source: string, data: Record<string, unknown>) => ({
  specversion: "1.0",
  type,
  source,
  id: crypto.randomUUID(),
  time: "2026-12-21T12:00:00.000Z",
  data,
});

const referred = (data: Record<string, unknown> = {}) =>
  event("gatekeeper.user.referred", "omni.gatekeeper", {
    userId: USER,
    code: "jane",
    emailSha256: hashEmail("customer@example.com"),
    referredAt: "2026-02-01T09:00:00.000Z",
    ...data,
  });

const paid = (data: Record<string, unknown> = {}) =>
  event("aether.invoice.paid", "omni.aether", {
    invoiceId: "in_1",
    billingAccountId: "ba_1",
    entityType: "organization",
    entityId: "org-customer",
    ownerUserId: USER,
    appIds: ["fractal"],
    commissionableAmount: 2900,
    currency: "USD",
    paidAt: "2026-02-03T15:00:00.000Z",
    ...data,
  });

const refunded = (data: Record<string, unknown> = {}) =>
  event("aether.invoice.refunded", "omni.aether", {
    invoiceId: "in_1",
    chargeId: "ch_1",
    amountRefunded: 3190,
    amountCharged: 3190,
    currency: "USD",
    fullyRefunded: true,
    refundedAt: "2026-02-10T10:00:00.000Z",
    ...data,
  });

// Stripe reports a dispute as it opens, changes and closes; `time` orders the reports
const disputed = (
  status: string,
  time: string,
  data: Record<string, unknown> = {},
) => ({
  ...event("aether.invoice.disputed", "omni.aether", {
    invoiceId: "in_1",
    chargeId: "ch_1",
    disputeId: "dp_1",
    status,
    amountDisputed: 3190,
    currency: "USD",
    disputedAt: "2026-02-20T10:00:00.000Z",
    ...data,
  }),
  time,
});

const T1 = "2026-02-20T10:00:00.000Z";
const T2 = "2026-02-25T10:00:00.000Z";
const T3 = "2026-03-20T10:00:00.000Z";

describe("POST /webhooks/omni-partners", () => {
  const ctx = setupTestContext();
  let programId: string;
  let partnerId: string;
  let codeId: string;

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedProgram = async (org: string, recurringMonths: number | null) => {
    const program = await one(
      "insert into partner_program (organization_id, name, recurring_months, link_site) values ($1, 'Omni creators', $2, 'https://omni.dev') returning id",
      [org, recurringMonths],
    );
    const person = await one(
      "insert into person (organization_id, first_name, emails) values ($1, 'Jane', $2) returning id",
      [org, ["Jane@Example.com", "jane.alt@example.com"]],
    );
    const partner = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-01-01') returning id",
      [org, program, person],
    );
    const code = await one(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE') returning id",
      [org, partner],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.2, '2026-01-01')",
      [org, program],
    );
    return { program, partner, code };
  };

  beforeEach(async () => {
    const seeded = await seedProgram(ORG, 12);
    programId = seeded.program;
    partnerId = seeded.partner;
    codeId = seeded.code;
  });

  const post = (
    body: unknown,
    {
      signature,
      secret = SECRET,
      organizationId = ORG,
      excluded = [],
    }: {
      signature?: string | null;
      secret?: string;
      organizationId?: string;
      excluded?: string[];
    } = {},
  ) => {
    const raw = JSON.stringify(body);
    return createOmniPartnersWebhook({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      webhookSecret: secret,
      organizationId,
      excludedWorkspaceIds: () => new Set(excluded),
    }).handle(
      new Request("http://localhost/webhooks/omni-partners", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(signature === null
            ? {}
            : { "x-vortex-signature": signature ?? sign(raw) }),
        },
        body: raw,
      }),
    );
  };

  const referrals = async () =>
    (
      await ctx.pool.query(
        `select organization_id, user_id, partner_id, referral_code_id, code,
                email_sha256, referred_at, first_paid_at, uncredited_reason
           from referral order by created_at`,
      )
    ).rows;

  const conversions = async () =>
    (
      await ctx.pool.query(
        `select v.organization_id, v.program_id, v.partner_id, v.referral_code_id,
                v.code, v.channel, v.source, v.attribution, v.external_order_id,
                v.occurred_on::text, v.base_amount::text, v.currency, v.state,
                v.review_reason
           from conversion v order by v.occurred_on, v.external_order_id`,
      )
    ).rows;

  const kept = async () =>
    (
      await ctx.pool.query(
        `select organization_id, owner_sha256, invoice_id,
                commissionable_amount::int, currency, paid_at
           from unreferred_invoice order by paid_at`,
      )
    ).rows;

  const commissions = async () =>
    (
      await ctx.pool.query(
        `select c.amount::text, c.rate::text, c.status, c.hold_until::text,
                c.reversal_reason, v.external_order_id
           from commission c join conversion v on v.id = c.conversion_id
          order by v.external_order_id, c.created_at`,
      )
    ).rows;

  test("fails closed without a secret or a workspace, and refuses a bad signature", async () => {
    expect((await post(referred(), { secret: "" })).status).toBe(503);
    expect((await post(referred(), { organizationId: "" })).status).toBe(503);
    expect((await post(referred(), { signature: null })).status).toBe(401);
    expect((await post(referred(), { signature: "00ff" })).status).toBe(401);
    expect(await referrals()).toEqual([]);
  });

  describe("gatekeeper.user.referred", () => {
    test("records the referral against the partner whose code it is, once", async () => {
      expect((await post(referred())).status).toBe(200);
      // Redelivered, and a later code for the same user: the first stands
      expect((await post(referred())).status).toBe(200);
      expect((await post(referred({ code: "other" }))).status).toBe(200);

      const rows = await referrals();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        organization_id: ORG,
        user_id: USER,
        partner_id: partnerId,
        referral_code_id: codeId,
        code: "jane",
        email_sha256: hashEmail("customer@example.com"),
        first_paid_at: null,
        uncredited_reason: null,
      });
      expect(new Date(rows[0].referred_at).toISOString()).toBe(
        "2026-02-01T09:00:00.000Z",
      );
    });

    test("a code no partner holds is skipped, and nothing is kept", async () => {
      expect((await post(referred({ code: "nobody" }))).status).toBe(200);
      // Malformed codes and ids are acked without effect
      expect((await post(referred({ code: "UP CASE!" }))).status).toBe(200);
      expect((await post(referred({ userId: "" }))).status).toBe(200);
      expect(await referrals()).toEqual([]);
    });

    test("a code in another workspace is not this program's", async () => {
      await seedProgram(OTHER_ORG, 12);
      await ctx.pool.query("delete from referral_code where id = $1", [codeId]);
      expect((await post(referred())).status).toBe(200);
      expect(await referrals()).toEqual([]);
    });

    test("the partner referring their own email earns nothing", async () => {
      await post(referred({ emailSha256: hashEmail("jane.alt@example.com") }));
      expect((await referrals())[0]).toMatchObject({
        partner_id: partnerId,
        uncredited_reason: "self_referral",
      });

      await post(paid());
      expect(await conversions()).toEqual([]);
    });

    test("a sign-up while the partner is paused is credited, its invoices held for review until the pause ends", async () => {
      await ctx.pool.query(
        "update partner set status = 'paused', paused_on = '2026-01-20', pause_reason = 'Missing disclosure' where id = $1",
        [partnerId],
      );
      expect((await post(referred())).status).toBe(200);
      expect(await referrals()).toMatchObject([
        { user_id: USER, partner_id: partnerId, uncredited_reason: null },
      ]);

      await post(paid());
      expect(await conversions()).toMatchObject([
        { external_order_id: "in_1", state: "review", review_reason: "partner_paused" },
      ]);

      // Resumed: the next invoice earns as usual
      await ctx.pool.query(
        "update partner set status = 'approved', paused_on = null, pause_reason = null where id = $1",
        [partnerId],
      );
      await post(paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }));
      expect(await conversions()).toMatchObject([
        { external_order_id: "in_1", state: "review" },
        { external_order_id: "in_2", state: "counted", review_reason: null },
      ]);
    });

    test("a referral kept uncredited during a pause before this change earns from now on", async () => {
      await post(referred());
      await ctx.pool.query(
        "update referral set uncredited_reason = 'partner_paused'",
      );
      await post(paid());
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });

    /** A second approved partner in the program, holding `code` */
    const seedPartner = async (code: string, emails: string[]) => {
      const person = await one(
        "insert into person (organization_id, first_name, emails) values ($1, 'Grace', $2) returning id",
        [ORG, emails],
      );
      const partner = await one(
        "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-01-01') returning id",
        [ORG, programId, person],
      );
      const codeRow = await one(
        "insert into referral_code (organization_id, partner_id, code) values ($1, $2, $3) returning id",
        [ORG, partner, code],
      );
      return { partner, code: codeRow };
    };

    const sha256 = (value: string) =>
      createHash("sha256").update(value).digest("hex");

    test("a site's own newer tag does not push out the partner's code behind it", async () => {
      expect(
        (await post(referred({ code: "site-tag", codes: ["site-tag", "jane"] })))
          .status,
      ).toBe(200);

      expect(await referrals()).toMatchObject([
        {
          user_id: USER,
          partner_id: partnerId,
          referral_code_id: codeId,
          code: "jane",
          uncredited_reason: null,
        },
      ]);

      await post(paid());
      expect(await conversions()).toMatchObject([
        { partner_id: partnerId, code: "jane", state: "counted" },
      ]);
    });

    test("the newest partner code is credited over an older partner's", async () => {
      const grace = await seedPartner("GRACE", ["grace@example.com"]);
      await post(
        referred({ code: "site", codes: ["site", "grace", "jane"] }),
      );

      expect(await referrals()).toMatchObject([
        { partner_id: grace.partner, code: "grace", uncredited_reason: null },
      ]);
    });

    test("a switched-off newest partner code credits nobody, never an older partner's code", async () => {
      const grace = await seedPartner("GRACE", ["grace@example.com"]);
      await ctx.pool.query(
        "update referral_code set active = false where id = $1",
        [grace.code],
      );
      await post(referred({ userId: "user-1", codes: ["grace", "jane"] }));

      // A site's tag in front still does not hide the switched-off code
      await post(
        referred({ userId: "user-2", codes: ["site", "grace", "jane"] }),
      );

      // The older code switched off too: still the newest is recorded
      await ctx.pool.query(
        "update referral_code set active = false where id = $1",
        [codeId],
      );
      await post(referred({ userId: "user-3", codes: ["grace", "jane"] }));

      expect(
        (await referrals()).map((r) => [
          r.user_id,
          r.partner_id,
          r.code,
          r.uncredited_reason,
        ]),
      ).toEqual([
        ["user-1", grace.partner, "grace", "code_inactive"],
        ["user-2", grace.partner, "grace", "code_inactive"],
        ["user-3", grace.partner, "grace", "code_inactive"],
      ]);

      // Nothing is earned on the older partner's code
      await post(paid({ ownerUserId: "user-1" }));
      expect(
        (await conversions()).filter((c) => c.partner_id === partnerId),
      ).toEqual([]);
    });

    test("when no recent code is a partner's, nothing is kept", async () => {
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(
          (await post(referred({ code: "site", codes: ["site", "nobody"] })))
            .status,
        ).toBe(200);
        expect(log).toHaveBeenCalledWith(
          "[Omni partners] referral: unknown_code",
        );
      } finally {
        log.mockRestore();
      }
      expect(await referrals()).toEqual([]);
    });

    test("malformed entries in the codes are skipped, and an unusable list falls back to the code", async () => {
      await post(
        referred({ userId: "user-1", codes: ["UP CASE!", 7, "jane"] }),
      );
      await post(referred({ userId: "user-2", code: "jane", codes: "jane" }));
      await post(referred({ userId: "user-3", code: "jane", codes: ["x"] }));

      expect((await referrals()).map((r) => [r.user_id, r.code])).toEqual([
        ["user-1", "jane"],
        ["user-2", "jane"],
        ["user-3", "jane"],
      ]);
    });

    test("a plus-address of the partner's own email earns nothing", async () => {
      await post(
        referred({
          emailSha256: hashEmail("jane+omni@example.com"),
          emailCanonicalSha256: sha256("jane@example.com"),
        }),
      );

      expect((await referrals())[0]).toMatchObject({
        partner_id: partnerId,
        uncredited_reason: "self_referral",
        // the plain hash is what is kept, as before
        email_sha256: hashEmail("jane+omni@example.com"),
      });
    });

    test("a Gmail address with the dots moved is the partner's own", async () => {
      await seedPartner("GRACE", ["Grace.Hopper@gmail.com"]);
      await post(
        referred({
          code: "grace",
          codes: ["grace"],
          emailSha256: hashEmail("g.r.a.c.e.hopper+x@googlemail.com"),
          emailCanonicalSha256: sha256("gracehopper@gmail.com"),
        }),
      );

      expect((await referrals())[0]).toMatchObject({
        code: "grace",
        uncredited_reason: "self_referral",
      });
    });

    test("a payload without the recent codes or the canonical hash still works", async () => {
      // the original payload: one code and the plain hash
      await post(referred({ userId: "user-1" }));
      // a plus-address is caught only once the canonical hash is sent
      await post(
        referred({
          userId: "user-2",
          emailSha256: hashEmail("jane+omni@example.com"),
        }),
      );
      // but an address that is the canonical form of a partner's own is
      await ctx.pool.query(
        "update person set emails = array['jane+shop@example.com']",
      );
      await post(
        referred({ userId: "user-3", emailSha256: hashEmail("jane@example.com") }),
      );

      expect(
        (await referrals()).map((r) => [r.user_id, r.code, r.uncredited_reason]),
      ).toEqual([
        ["user-1", "jane", null],
        ["user-2", "jane", null],
        ["user-3", "jane", "self_referral"],
      ]);
    });

    test("a removed partner, a switched-off code, or a sign-up outside the partner's dates earns nothing", async () => {
      await ctx.pool.query(
        "update partner set status = 'removed', ended_on = '2026-01-20' where id = $1",
        [partnerId],
      );
      await post(referred({ userId: "user-1" }));

      await ctx.pool.query(
        "update partner set status = 'approved', ended_on = null where id = $1",
        [partnerId],
      );
      await ctx.pool.query(
        "update referral_code set active = false where id = $1",
        [codeId],
      );
      await post(referred({ userId: "user-2" }));

      await ctx.pool.query("update referral_code set active = true where id = $1", [
        codeId,
      ]);
      await ctx.pool.query(
        "update partner set ended_on = '2026-01-31' where id = $1",
        [partnerId],
      );
      await post(referred({ userId: "user-3" }));

      expect(
        (await referrals()).map((r) => [r.user_id, r.uncredited_reason]),
      ).toEqual([
        ["user-1", "partner_inactive"],
        ["user-2", "code_inactive"],
        ["user-3", "partner_inactive"],
      ]);
    });
  });

  describe("aether.invoice.paid", () => {
    beforeEach(async () => {
      await post(referred());
    });

    test("credits nothing for Omni's own or a first-party workspace", async () => {
      expect(
        (await post(paid(), { excluded: ["org-customer"] })).status,
      ).toBe(200);
      expect(
        (
          await post(paid({ invoiceId: "in_own", entityId: ORG }))
        ).status,
      ).toBe(200);

      expect(await conversions()).toEqual([]);
      expect(await commissions()).toEqual([]);
      // An excluded invoice never starts the recurring window
      expect((await referrals())[0]?.first_paid_at).toBeNull();
    });

    test("credits the partner at the program's rate, held for its hold period", async () => {
      expect((await post(paid())).status).toBe(200);

      expect(await conversions()).toEqual([
        {
          organization_id: ORG,
          program_id: programId,
          partner_id: partnerId,
          referral_code_id: codeId,
          code: "jane",
          channel: "omni",
          source: "event",
          attribution: "link",
          external_order_id: "in_1",
          occurred_on: "2026-02-03",
          base_amount: "29.00",
          currency: "USD",
          state: "counted",
          review_reason: null,
        },
      ]);
      expect(await commissions()).toEqual([
        {
          amount: "5.80",
          rate: "0.2000",
          status: "pending",
          hold_until: "2026-03-05",
          reversal_reason: null,
          external_order_id: "in_1",
        },
      ]);
      expect(
        new Date((await referrals())[0].first_paid_at).toISOString(),
      ).toBe("2026-02-03T15:00:00.000Z");
    });

    test("a redelivered invoice changes nothing", async () => {
      await post(paid());
      await post(paid());
      expect(await conversions()).toHaveLength(1);
      expect(await commissions()).toHaveLength(1);
    });

    test("invoices earn for the program's recurring months from the first paid one", async () => {
      // A $0 invoice (a trial) earns nothing and does not start the window
      await post(
        paid({
          invoiceId: "in_0",
          commissionableAmount: 0,
          paidAt: "2026-02-02T00:00:00.000Z",
        }),
      );
      expect((await referrals())[0].first_paid_at).toBeNull();

      await post(paid());
      await post(
        paid({ invoiceId: "in_12", paidAt: "2027-01-03T15:00:00.000Z" }),
      );
      await post(
        paid({ invoiceId: "in_13", paidAt: "2027-02-03T16:00:00.000Z" }),
      );

      expect((await conversions()).map((c) => c.external_order_id)).toEqual([
        "in_1",
        "in_12",
      ]);
      expect(
        new Date((await referrals())[0].first_paid_at).toISOString(),
      ).toBe("2026-02-03T15:00:00.000Z");
    });

    test("a one-time program credits only the first paid invoice", async () => {
      await ctx.pool.query(
        "update partner_program set recurring_months = null where id = $1",
        [programId],
      );
      await post(paid());
      await post(paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }));
      expect((await conversions()).map((c) => c.external_order_id)).toEqual([
        "in_1",
      ]);
    });

    test("an invoice without its owner is not credited, with a warning naming only the invoice", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect((await post(paid({ ownerUserId: null }))).status).toBe(200);
        // A $0 invoice has nothing to lose, so it is not worth a warning
        await post(
          paid({ invoiceId: "in_0", ownerUserId: null, commissionableAmount: 0 }),
        );

        expect(warn.mock.calls).toEqual([
          [
            "[Omni partners] invoice in_1 paid without an owner user id, not credited",
          ],
        ]);
        expect(await conversions()).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });

    test("an invoice of a customer nobody referred is kept for their referral, by a hash of their id", async () => {
      await post(paid({ ownerUserId: "someone-else" }));
      expect(await conversions()).toEqual([]);

      const rows = await kept();
      expect(rows).toEqual([
        {
          organization_id: ORG,
          owner_sha256: userIdSha256("someone-else"),
          invoice_id: "in_1",
          commissionable_amount: 2900,
          currency: "USD",
          paid_at: expect.anything(),
        },
      ]);
      expect(JSON.stringify(rows)).not.toContain("someone-else");
    });

    test("another currency waits for review, converted from its minor units", async () => {
      await post(paid({ commissionableAmount: 500, currency: "JPY" }));
      expect(await conversions()).toMatchObject([
        { base_amount: "500.00", currency: "JPY", state: "review", review_reason: "currency" },
      ]);
      expect(await commissions()).toEqual([]);
    });

    test("an invoice while the partner is paused waits for review; after they end it is not credited", async () => {
      await ctx.pool.query(
        "update partner set status = 'paused', paused_on = '2026-02-03', pause_reason = 'Missing disclosure' where id = $1",
        [partnerId],
      );
      await post(paid());
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "partner_paused" },
      ]);

      await ctx.pool.query(
        "update partner set status = 'removed', paused_on = null, pause_reason = null, ended_on = '2026-02-28' where id = $1",
        [partnerId],
      );
      await post(paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }));
      expect(await conversions()).toHaveLength(1);
    });
  });

  describe("aether.invoice.refunded", () => {
    beforeEach(async () => {
      await post(referred());
      await post(paid());
    });

    const statement = async () =>
      (await partnerStatements(ctx.db, ORG, programId, "2026-04-01"))[0]!;

    const payAll = async () => {
      const payout = await one(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on) values ($1, $2, 5.80, 'USD', '2026-03-10') returning id",
        [ORG, partnerId],
      );
      await ctx.pool.query(
        "update commission set status = 'paid', approved_at = now(), paid_at = now(), payout_id = $1",
        [payout],
      );
    };

    test("a full refund excludes the conversion and reverses its commission", async () => {
      expect((await post(refunded())).status).toBe(200);
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "refunded" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "refund" },
      ]);

      // Redelivered: nothing more
      await post(refunded());
      expect(await commissions()).toHaveLength(1);
    });

    test("a full refund after payout claws the paid commission back", async () => {
      await payAll();

      await post(refunded());
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "refund" },
      ]);
    });

    // An invoice for its plan lines alone: the $29.00 base is the whole charge
    const pureRefund = (data: Record<string, unknown>) =>
      refunded({ amountCharged: 2900, fullyRefunded: false, ...data });

    test("a partial refund of an invoice for its plan lines alone earns on what is left, whatever order the refunds arrive in", async () => {
      // $10.00 of the $29.00 charge refunded: $19.00 of the base is left
      expect((await post(pureRefund({ amountRefunded: 1000 }))).status).toBe(
        200,
      );
      expect(await conversions()).toMatchObject([
        { state: "counted", review_reason: null, base_amount: "19.00" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "pending", amount: "3.80", reversal_reason: null },
      ]);

      // Redelivered, or an older refund after it: nothing more
      await post(pureRefund({ amountRefunded: 1000 }));
      await post(pureRefund({ amountRefunded: 500 }));
      expect(await conversions()).toMatchObject([{ base_amount: "19.00" }]);

      // A further refund is worked out from the credited base, not the reduced one
      await post(pureRefund({ amountRefunded: 1500 }));
      expect(await conversions()).toMatchObject([
        { state: "counted", base_amount: "14.00" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "pending", amount: "2.80" },
      ]);

      // Refunded down to nothing: excluded as a full refund
      await post(pureRefund({ amountRefunded: 2900 }));
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "refunded" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "refund" },
      ]);
    });

    test("a partial refund after payout claws back just the difference, netted from the next payout", async () => {
      await payAll();

      await post(pureRefund({ amountRefunded: 1000 }));
      expect(await commissions()).toEqual([
        expect.objectContaining({ status: "paid", amount: "3.80" }),
        expect.objectContaining({
          status: "reversed",
          amount: "2.00",
          reversal_reason: "refund",
        }),
      ]);
      expect(await statement()).toMatchObject({
        earned: "3.80",
        paid: "5.80",
        owed: "-2.00",
        clawedBack: "2.00",
      });

      // Redelivered: nothing more is taken back
      await post(pureRefund({ amountRefunded: 1000 }));
      expect(await commissions()).toHaveLength(2);

      // A second partial refund takes the next difference
      await post(pureRefund({ amountRefunded: 1500 }));
      expect(await commissions()).toEqual([
        expect.objectContaining({ status: "paid", amount: "2.80" }),
        expect.objectContaining({ status: "reversed", amount: "2.00" }),
        expect.objectContaining({ status: "reversed", amount: "1.00" }),
      ]);
      expect((await statement()).owed).toBe("-3.00");

      // Then the rest: the whole payment comes back
      await post(pureRefund({ amountRefunded: 2900, fullyRefunded: true }));
      expect(await statement()).toMatchObject({
        earned: "0.00",
        owed: "-5.80",
        clawedBack: "5.80",
      });
    });

    test("an approved commission is lowered before it is paid", async () => {
      await ctx.pool.query(
        "update commission set status = 'approved', approved_at = now()",
      );
      await post(pureRefund({ amountRefunded: 1000 }));
      expect(await commissions()).toEqual([
        expect.objectContaining({ status: "approved", amount: "3.80" }),
        expect.objectContaining({ status: "reversed", amount: "2.00" }),
      ]);
      expect(await statement()).toMatchObject({
        earned: "3.80",
        owed: "3.80",
        clawedBack: "0.00",
      });
    });

    describe("on an invoice with more than its plan lines", () => {
      // The $31.90 charge also paid for tax (or an overage line), so the
      // refund may not have come off the $29.00 plan base
      const conversionId = async () =>
        (await ctx.pool.query<{ id: string }>("select id from conversion"))
          .rows[0]!.id;

      const count = async (baseAmount?: string) =>
        resolveConversion(ctx.db, ORG, {
          conversionId: await conversionId(),
          decision: "COUNT",
          baseAmount,
          decidedBy: "user-owner",
        });

      test("a partial refund holds the sale for review instead of spreading it across the charge", async () => {
        await post(refunded({ amountRefunded: 1000, fullyRefunded: false }));
        expect(await conversions()).toMatchObject([
          { state: "review", review_reason: "refunded", base_amount: "29.00" },
        ]);
        expect(await commissions()).toMatchObject([
          { status: "reversed", amount: "5.80", reversal_reason: "refund" },
        ]);

        // Redelivered: nothing more
        await post(refunded({ amountRefunded: 1000, fullyRefunded: false }));
        expect(await commissions()).toHaveLength(1);

        // A full refund still excludes it outright
        await post(refunded());
        expect(await conversions()).toMatchObject([
          { state: "excluded", review_reason: "refunded" },
        ]);
      });

      test("the owner counts it on the base left after the refund", async () => {
        await post(refunded({ amountRefunded: 1000, fullyRefunded: false }));

        // Counting it as credited could pay on what was refunded
        await expect(count()).rejects.toMatchObject({
          code: "INVALID_AMOUNT",
          message: expect.stringContaining("partly refunded"),
        });

        await count("20.00");
        expect(await conversions()).toMatchObject([
          { state: "counted", review_reason: "refunded", base_amount: "20.00" },
        ]);
        expect(await commissions()).toMatchObject([
          { status: "pending", amount: "4.00", reversal_reason: null },
        ]);

        // A later partial refund is held again, not spread over the owner's base
        await post(refunded({ amountRefunded: 1500, fullyRefunded: false }));
        expect(await conversions()).toMatchObject([
          { state: "review", review_reason: "refunded", base_amount: "20.00" },
        ]);
      });

      test("a paid commission is taken back while held, and paid again on the owner's base", async () => {
        await payAll();
        await post(refunded({ amountRefunded: 1000, fullyRefunded: false }));
        expect(await conversions()).toMatchObject([
          { state: "review", review_reason: "refunded" },
        ]);
        // Taken back once, when the hold starts: the next payout nets it
        expect(await commissions()).toMatchObject([
          { status: "reversed", amount: "5.80", reversal_reason: "refund" },
        ]);
        expect(await statement()).toMatchObject({ earned: "0.00", owed: "-5.80" });

        const events = await count("20.00");
        expect(events.map((e) => [e.type, e.data.amount])).toEqual([
          ["mantle.commission.approved", "4.00"],
        ]);
        expect(await commissions()).toEqual([
          expect.objectContaining({
            status: "reversed",
            amount: "5.80",
            reversal_reason: "refund",
          }),
          expect.objectContaining({ status: "approved", amount: "4.00", rate: "0.2000" }),
        ]);
        expect(await statement()).toMatchObject({
          earned: "4.00",
          owed: "-1.80",
          clawedBack: "5.80",
        });

        // Counting it the same way again changes nothing
        expect(await count("20.00")).toEqual([]);
      });
    });

    test("a refund of an invoice that earned nothing is ignored", async () => {
      expect((await post(refunded({ invoiceId: "in_unknown" }))).status).toBe(
        200,
      );
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });
  });

  describe("aether.invoice.disputed", () => {
    beforeEach(async () => {
      await post(referred());
      await post(paid());
    });

    const statement = async () =>
      (await partnerStatements(ctx.db, ORG, programId, "2026-04-01"))[0]!;

    const payAll = async () => {
      const payout = await one(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on) values ($1, $2, 5.80, 'USD', '2026-03-10') returning id",
        [ORG, partnerId],
      );
      await ctx.pool.query(
        "update commission set status = 'paid', approved_at = now(), paid_at = now(), payout_id = $1",
        [payout],
      );
    };

    test("an open dispute holds the invoice for review until it is won", async () => {
      expect((await post(disputed("needs_response", T1))).status).toBe(200);
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "disputed" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "chargeback" },
      ]);

      // Redelivered, and a later open status: still held, nothing more
      await post(disputed("needs_response", T1));
      await post(disputed("under_review", T2));
      expect(await commissions()).toHaveLength(1);

      // Won: counted again, its commission pending once more
      await post(disputed("won", T3));
      expect(await conversions()).toMatchObject([
        { state: "counted", review_reason: null },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "pending", amount: "5.80", reversal_reason: null },
      ]);
    });

    test("an inquiry closed or prevented releases the hold too", async () => {
      await post(disputed("warning_needs_response", T1));
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "disputed" },
      ]);
      await post(disputed("warning_closed", T2));
      expect(await conversions()).toMatchObject([{ state: "counted" }]);

      await post(disputed("needs_response", T1, { disputeId: "dp_2" }));
      expect(await conversions()).toMatchObject([{ state: "review" }]);
      await post(disputed("prevented", T2, { disputeId: "dp_2" }));
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });

    test("reports out of order never reopen a closed dispute", async () => {
      // The closing report arrives first, then the older ones
      await post(disputed("won", T3));
      await post(disputed("needs_response", T1));
      await post(disputed("under_review", T2));
      expect(await conversions()).toMatchObject([
        { state: "counted", review_reason: null },
      ]);
      expect(await commissions()).toMatchObject([{ status: "pending" }]);

      // A lost dispute stays lost whatever arrives after it
      await post(disputed("lost", T3, { disputeId: "dp_2" }));
      await post(disputed("needs_response", T1, { disputeId: "dp_2" }));
      await post(disputed("under_review", T3, { disputeId: "dp_2" }));
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "disputed" },
      ]);
    });

    test("a lost dispute after payout excludes the invoice and claws the commission back", async () => {
      await payAll();
      await post(disputed("needs_response", T1));
      // Taken back once, when the hold starts: the next payout nets it
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "chargeback" },
      ]);
      expect(await statement()).toMatchObject({
        earned: "0.00",
        owed: "-5.80",
        clawedBack: "5.80",
      });

      await post(disputed("lost", T2));
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "disputed" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "chargeback" },
      ]);
      expect(await statement()).toMatchObject({
        owed: "-5.80",
        clawedBack: "5.80",
      });

      // Redelivered: nothing more
      await post(disputed("lost", T2));
      expect(await commissions()).toHaveLength(1);
    });

    test("a paid invoice held and then won earns again at its rate, for the next payout", async () => {
      await payAll();
      await post(disputed("needs_response", T1));
      await post(disputed("won", T2));
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "chargeback", amount: "5.80" },
        { status: "approved", reversal_reason: null, amount: "5.80", rate: "0.2000" },
      ]);
      // Paid once, taken back once, earned again: nothing more is owed
      expect(await statement()).toMatchObject({ earned: "5.80", owed: "0.00" });

      // Redelivered: nothing more
      await post(disputed("won", T2));
      expect(await commissions()).toHaveLength(2);
    });

    test("a held invoice cannot be counted by hand while the dispute is open", async () => {
      await post(disputed("needs_response", T1));
      const [{ id }] = (
        await ctx.pool.query<{ id: string }>("select id from conversion")
      ).rows as [{ id: string }];
      const count = () =>
        resolveConversion(ctx.db, ORG, {
          conversionId: id,
          decision: "COUNT",
          decidedBy: "user-owner",
        });

      await expect(count()).rejects.toMatchObject({ code: "DISPUTED" });

      await post(disputed("lost", T2));
      await expect(count()).rejects.toMatchObject({ code: "DISPUTED" });
    });

    test("an invoice in review for another reason keeps it through a won dispute", async () => {
      await ctx.pool.query(
        "update conversion set state = 'review', review_reason = 'currency'",
      );
      await post(disputed("needs_response", T1));
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "currency" },
      ]);
      await post(disputed("won", T2));
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "currency" },
      ]);
    });

    test("a dispute on an invoice that earned nothing, or missing its status, is ignored", async () => {
      expect(
        (await post(disputed("lost", T1, { invoiceId: "in_unknown" }))).status,
      ).toBe(200);
      expect((await post(disputed("", T1))).status).toBe(200);
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });
  });

  describe("an invoice paid before its referral", () => {
    test("is credited when the referral arrives, starting the window at the first invoice", async () => {
      await post(
        paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }),
      );
      await post(paid());
      expect(await conversions()).toEqual([]);
      expect(await kept()).toHaveLength(2);

      expect((await post(referred())).status).toBe(200);

      expect(await conversions()).toMatchObject([
        {
          partner_id: partnerId,
          external_order_id: "in_1",
          occurred_on: "2026-02-03",
          state: "counted",
        },
        {
          partner_id: partnerId,
          external_order_id: "in_2",
          occurred_on: "2026-03-03",
          state: "counted",
        },
      ]);
      expect(await commissions()).toMatchObject([
        { amount: "5.80", status: "pending", external_order_id: "in_1" },
        { amount: "5.80", status: "pending", external_order_id: "in_2" },
      ]);
      expect(
        new Date((await referrals())[0].first_paid_at).toISOString(),
      ).toBe("2026-02-03T15:00:00.000Z");
      expect(await kept()).toEqual([]);

      // Redelivered afterwards, nothing more
      await post(referred());
      await post(paid());
      expect(await conversions()).toHaveLength(2);
      expect(await commissions()).toHaveLength(2);
    });

    test("is credited in paid order, whatever order the invoices arrived in", async () => {
      await ctx.pool.query(
        "update partner_program set recurring_months = null where id = $1",
        [programId],
      );
      await post(
        paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }),
      );
      await post(paid());

      await post(referred());

      expect((await conversions()).map((c) => c.external_order_id)).toEqual([
        "in_1",
      ]);
    });

    test("redelivered while kept, is kept once", async () => {
      await post(paid());
      await post(paid());
      expect(await kept()).toHaveLength(1);

      await post(referred());
      expect(await conversions()).toHaveLength(1);
      expect(await commissions()).toHaveLength(1);
    });

    test("kept past the retention earns nothing, and is pruned", async () => {
      await post(paid());
      await post(
        paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }),
      );
      await ctx.pool.query(
        "update unreferred_invoice set created_at = now() - interval '11 days' where invoice_id = 'in_1'",
      );

      expect(await pruneUnreferredInvoices(ctx.db)).toBe(1);
      expect((await kept()).map((row) => row.invoice_id)).toEqual(["in_2"]);

      // One that expired before the prune ran is ignored too
      await ctx.pool.query(
        "update unreferred_invoice set created_at = now() - interval '11 days'",
      );
      await post(referred());
      expect(await conversions()).toEqual([]);
      expect(await kept()).toEqual([]);
      expect((await referrals())[0]?.first_paid_at).toBeNull();
    });

    test("is discarded when the referral earns nothing or names no partner", async () => {
      await post(paid());
      await post(referred({ emailSha256: hashEmail("jane.alt@example.com") }));
      expect((await referrals())[0]).toMatchObject({
        uncredited_reason: "self_referral",
      });
      expect(await conversions()).toEqual([]);
      expect(await commissions()).toEqual([]);
      expect(await kept()).toEqual([]);

      await post(paid({ ownerUserId: "someone-else" }));
      await post(referred({ userId: "someone-else", code: "nobody" }));
      expect(await kept()).toEqual([]);
    });

    test("an excluded workspace's or a $0 invoice is not kept", async () => {
      await post(paid(), { excluded: ["org-customer"] });
      await post(paid({ invoiceId: "in_own", entityId: ORG }));
      await post(paid({ invoiceId: "in_0", commissionableAmount: 0 }));
      expect(await kept()).toEqual([]);
    });

    test("a refund or chargeback before the referral is applied when it is credited", async () => {
      await post(paid());
      await post(
        paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }),
      );
      await post(refunded());
      await post(disputed("needs_response", T1, { invoiceId: "in_2" }));
      // Neither finds a conversion yet, so both wait for the sale
      expect(
        (
          await ctx.pool.query(
            "select external_order_id from pending_adjustment order by external_order_id",
          )
        ).rows,
      ).toEqual([{ external_order_id: "in_1" }, { external_order_id: "in_2" }]);

      await post(referred());

      expect(await conversions()).toMatchObject([
        { external_order_id: "in_1", state: "excluded", review_reason: "refunded" },
        { external_order_id: "in_2", state: "review", review_reason: "disputed" },
      ]);
      expect(
        (await commissions()).filter((c) => c.status !== "reversed"),
      ).toEqual([]);
      expect(
        (await ctx.pool.query("select id from pending_adjustment")).rows,
      ).toEqual([]);
    });
  });

  // Delivered to the IdP webhook, flattened by Vortex like organization.deleted
  describe("user.deleted on /webhooks/idp", () => {
    const IDP_SECRET = "test-idp-secret";

    const deleted = (data: Record<string, unknown> = {}) => ({
      eventType: "user.deleted",
      userId: USER,
      timestamp: "2026-12-21T12:00:00.000Z",
      ...data,
    });

    const postDeleted = (
      body: unknown,
      {
        signature,
        omniPartnersOrganizationId = ORG,
      }: { signature?: string | null; omniPartnersOrganizationId?: string } = {},
    ) => {
      const raw = JSON.stringify(body);
      return createIdpWebhook({
        // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
        db: ctx.db as any,
        webhookSecret: IDP_SECRET,
        omniPartnersOrganizationId,
      }).handle(
        new Request("http://localhost/webhooks/idp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(signature === null
              ? {}
              : {
                  "x-idp-signature":
                    signature ??
                    createHmac("sha256", IDP_SECRET).update(raw).digest("hex"),
                }),
          },
          body: raw,
        }),
      );
    };

    test("refuses a bad signature or a missing user id, and acks without a program", async () => {
      await post(referred());
      expect((await postDeleted(deleted(), { signature: "00ff" })).status).toBe(
        401,
      );
      expect((await postDeleted(deleted(), { signature: null })).status).toBe(
        401,
      );
      expect((await postDeleted(deleted({ userId: "" }))).status).toBe(400);
      expect(
        (await postDeleted(deleted(), { omniPartnersOrganizationId: "" }))
          .status,
      ).toBe(200);
      expect(await referrals()).toMatchObject([{ user_id: USER }]);
    });

    test("deletes a referral that never paid, and does not record it again", async () => {
      await post(referred());
      expect((await postDeleted(deleted())).status).toBe(200);
      expect(await referrals()).toEqual([]);

      // The receipt holds a hash of the account id, never the id
      const receipts = (
        await ctx.pool.query<{ event_key: string }>(
          "select event_key from event_receipt where organization_id = $1",
          [ORG],
        )
      ).rows;
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.event_key).not.toContain(USER);

      // A sign-up reported after the deletion, and a redelivery, change nothing
      expect((await post(referred())).status).toBe(200);
      expect((await postDeleted(deleted())).status).toBe(200);
      expect(await referrals()).toEqual([]);
    });

    test("deletes a paid referral that earned nothing", async () => {
      await post(referred({ emailSha256: hashEmail("jane.alt@example.com") }));
      await post(paid());
      expect((await referrals())[0]).toMatchObject({
        uncredited_reason: "self_referral",
      });
      expect((await referrals())[0]?.first_paid_at).not.toBeNull();

      await postDeleted(deleted());
      expect(await referrals()).toEqual([]);
    });

    test("keeps a credited referral's commission records without the account's id or email hash", async () => {
      await post(referred());
      await post(paid());
      const conversionsBefore = await conversions();
      const commissionsBefore = await commissions();
      expect(conversionsBefore).toHaveLength(1);
      expect(commissionsBefore).toHaveLength(1);

      expect((await postDeleted(deleted())).status).toBe(200);

      const [row] = (
        await ctx.pool.query(
          "select id, user_id, email_sha256, partner_id, code, first_paid_at from referral",
        )
      ).rows;
      expect(row).toMatchObject({
        user_id: `deleted:${row.id}`,
        email_sha256: null,
        partner_id: partnerId,
        code: "jane",
      });
      expect(row.first_paid_at).not.toBeNull();
      expect(await conversions()).toEqual(conversionsBefore);
      expect(await commissions()).toEqual(commissionsBefore);

      // Redelivered, nothing changes, and a later invoice of the old id earns nothing
      expect((await postDeleted(deleted())).status).toBe(200);
      await post(paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }));
      expect(await referrals()).toMatchObject([{ user_id: `deleted:${row.id}` }]);
      expect(await conversions()).toEqual(conversionsBefore);
    });

    test("deletes invoices kept for the account's referral, and keeps no more", async () => {
      await post(paid());
      await post(paid({ ownerUserId: "someone-else", invoiceId: "in_other" }));
      expect(await kept()).toHaveLength(2);

      expect((await postDeleted(deleted())).status).toBe(200);
      expect((await kept()).map((row) => row.invoice_id)).toEqual([
        "in_other",
      ]);

      // An invoice of the deleted account is not kept, and a late referral earns nothing
      await post(
        paid({ invoiceId: "in_2", paidAt: "2026-03-03T15:00:00.000Z" }),
      );
      await post(referred());
      expect((await kept()).map((row) => row.invoice_id)).toEqual([
        "in_other",
      ]);
      expect(await referrals()).toEqual([]);
      expect(await conversions()).toEqual([]);
    });

    test("leaves another workspace's referral of the same account alone", async () => {
      const other = await seedProgram(OTHER_ORG, 12);
      await ctx.pool.query(
        "insert into referral (organization_id, user_id, partner_id, referral_code_id, code, email_sha256, referred_at) values ($1, $2, $3, $4, 'jane', $5, now())",
        [OTHER_ORG, USER, other.partner, other.code, hashEmail("customer@example.com")],
      );
      await post(referred());

      await postDeleted(deleted());

      expect(await referrals()).toMatchObject([
        {
          organization_id: OTHER_ORG,
          user_id: USER,
          email_sha256: hashEmail("customer@example.com"),
        },
      ]);
    });
  });
});
