import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { createHaloPartnersWebhook } from "lib/partners/haloPartnersWebhook";
import { resolveConversion } from "lib/partners/ledger";
import { approveCommissions } from "lib/partners/payouts";
import { setupTestContext } from "test/setup/testContext";

/**
 * A partner program selling on Halo: an order confirmed with a partner's code
 * (halo.order.confirmed) credits the partner on the items the code covers
 * after their discount (the whole item subtotal when the order does not say
 * which), held for the program's hold days, and a cancel
 * (halo.order.cancelled) or refund (halo.payment.refunded) undoes it
 */

const SECRET = "test-halo-partners-secret";
const ORG = "org-halo-partners";
const OTHER_ORG = "org-halo-partners-other";
const STORE = "8bed502c-0000-4000-8000-000000000001";
const OTHER_STORE = "8bed502c-0000-4000-8000-000000000002";
const ORDER = "0e7d1d7a-0000-4000-8000-0000000000a1";

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

// The CloudEvents envelope Vortex delivers (payloadMode "envelope")
const event = (type: string, data: Record<string, unknown>) => ({
  specversion: "1.0",
  type,
  source: "omni.halo",
  id: crypto.randomUUID(),
  time: "2026-12-21T12:00:00.000Z",
  data,
});

const confirmed = (data: Record<string, unknown> = {}) =>
  event("halo.order.confirmed", {
    orderId: ORDER,
    orderNumber: "ORD-1",
    storeId: STORE,
    organizationId: ORG,
    storeName: "Aerial",
    buyerEmail: "buyer@example.com",
    currency: "USD",
    subtotal: 5000,
    discountTotal: 500,
    shippingTotal: 599,
    taxTotal: 413,
    total: 5512,
    // One item the code covers: 5000, 500 off it
    lines: [
      {
        productId: "a3c0e3f1-0000-4000-8000-0000000000c0",
        quantity: 1,
        total: 5000,
        discountApplied: true,
        discountAmount: 500,
      },
    ],
    digitalDeliverables: [],
    shippingAddress: null,
    discountCode: "jane ",
    ...data,
  });

// An order for one covered item and nothing else: $45.00 paid, all of it the base
const pureOrder = () =>
  confirmed({ shippingTotal: 0, taxTotal: 0, total: 4500 });

const cancelled = (data: Record<string, unknown> = {}) =>
  event("halo.order.cancelled", {
    orderId: ORDER,
    storeId: STORE,
    organizationId: ORG,
    reason: "buyer asked",
    ...data,
  });

const refunded = (data: Record<string, unknown> = {}) =>
  event("halo.payment.refunded", {
    paymentId: "4f0c0f3e-0000-4000-8000-0000000000b1",
    orderId: ORDER,
    storeId: STORE,
    organizationId: ORG,
    amount: null,
    refundedAmount: 5512,
    currency: "USD",
    full: true,
    ...data,
  });

const disputed = (
  status: string,
  time: string,
  data: Record<string, unknown> = {},
) => ({
  ...event("halo.payment.disputed", {
    orderId: ORDER,
    storeId: STORE,
    organizationId: ORG,
    disputeId: "dp_1",
    status,
    amountDisputed: 5512,
    currency: "USD",
    disputedAt: "2027-01-05T10:00:00.000Z",
    ...data,
  }),
  time,
});

describe("POST /webhooks/halo-partners", () => {
  const ctx = setupTestContext();
  let programId: string;
  let partnerId: string;
  let codeId: string;

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedProgram = async (
    org: string,
    store: string | null,
    code = "JANE",
  ) => {
    const program = await one(
      "insert into partner_program (organization_id, name, halo_store_id) values ($1, 'Creators', $2) returning id",
      [org, store],
    );
    const person = await one(
      "insert into person (organization_id, first_name) values ($1, 'Jane') returning id",
      [org],
    );
    const partner = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-12-01') returning id",
      [org, program, person],
    );
    const referralCode = await one(
      "insert into referral_code (organization_id, partner_id, code, channel) values ($1, $2, $3, 'halo') returning id",
      [org, partner, code],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.2, '2026-12-01')",
      [org, program],
    );
    return { program, partner, code: referralCode };
  };

  beforeEach(async () => {
    const seeded = await seedProgram(ORG, STORE);
    programId = seeded.program;
    partnerId = seeded.partner;
    codeId = seeded.code;
  });

  const post = (
    body: unknown,
    {
      signature,
      secret = SECRET,
    }: { signature?: string | null; secret?: string } = {},
  ) => {
    const raw = JSON.stringify(body);
    return createHaloPartnersWebhook({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      webhookSecret: secret,
    }).handle(
      new Request("http://localhost/webhooks/halo-partners", {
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

  const conversions = async () =>
    (
      await ctx.pool.query(
        `select v.organization_id, v.program_id, v.partner_id, v.referral_code_id,
                v.code, v.channel, v.source, v.attribution, v.external_order_id,
                v.occurred_on::text, v.base_amount::text, v.currency, v.state,
                v.review_reason, v.facts
           from conversion v order by v.external_order_id`,
      )
    ).rows;

  const commissions = async () =>
    (
      await ctx.pool.query(
        `select c.amount::text, c.status, c.hold_until::text, c.reversal_reason
           from commission c order by c.created_at`,
      )
    ).rows;

  test("fails closed without a secret, and refuses a bad signature", async () => {
    expect((await post(confirmed(), { secret: "" })).status).toBe(503);
    expect((await post(confirmed(), { signature: null })).status).toBe(401);
    expect((await post(confirmed(), { signature: "00ff" })).status).toBe(401);
    expect(await conversions()).toEqual([]);
  });

  describe("halo.order.confirmed", () => {
    test("credits the partner on the item subtotal after the discount, held for the hold days, once", async () => {
      expect((await post(confirmed())).status).toBe(200);
      // Redelivered: nothing changes
      expect((await post(confirmed())).status).toBe(200);

      expect(await conversions()).toEqual([
        {
          organization_id: ORG,
          program_id: programId,
          partner_id: partnerId,
          referral_code_id: codeId,
          code: "JANE",
          channel: "halo",
          source: "event",
          attribution: "code",
          external_order_id: ORDER,
          occurred_on: "2026-12-21",
          base_amount: "45.00",
          currency: "USD",
          state: "counted",
          review_reason: null,
          facts: {
            orderValue: 50,
            discount: 5,
            orderTotal: 55.12,
            adjustedTotal: null,
            shipping: 5.99,
            salesTax: 4.13,
            notCovered: 0,
          },
        },
      ]);
      expect(await commissions()).toEqual([
        {
          amount: "9.00",
          status: "pending",
          hold_until: "2027-01-20",
          reversal_reason: null,
        },
      ]);
    });

    // A code scoped in Halo to the supplements, in a cart with a protein the
    // code leaves out: 3000 of covered items, 500 off them, and 2000 of protein
    const mixedLines = [
      {
        productId: "a3c0e3f1-0000-4000-8000-0000000000c1",
        quantity: 1,
        total: 3000,
        discountApplied: true,
        discountAmount: 500,
      },
      {
        productId: "a3c0e3f1-0000-4000-8000-0000000000c2",
        quantity: 2,
        total: 2000,
        discountApplied: false,
        discountAmount: 0,
      },
    ];

    test("a mixed cart earns only on the items the code covers, after their discount", async () => {
      expect((await post(confirmed({ lines: mixedLines }))).status).toBe(200);

      expect(await conversions()).toMatchObject([
        {
          base_amount: "25.00",
          state: "counted",
          facts: {
            orderValue: 50,
            discount: 5,
            orderTotal: 55.12,
            shipping: 5.99,
            salesTax: 4.13,
            notCovered: 20,
          },
        },
      ]);
      expect(await commissions()).toMatchObject([
        { amount: "5.00", status: "pending" },
      ]);

      // A full refund still takes it back
      await post(refunded());
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "refunded" },
      ]);
      expect(await commissions()).toMatchObject([
        { amount: "5.00", status: "reversed", reversal_reason: "refund" },
      ]);
    });

    test("an order whose code covers none of its lines earns nothing", async () => {
      await post(
        confirmed({
          lines: mixedLines.map((line) => ({
            ...line,
            discountApplied: false,
            discountAmount: 0,
          })),
        }),
      );

      expect(await conversions()).toMatchObject([
        { base_amount: "0.00", facts: { notCovered: 50 } },
      ]);
      // The ledger keeps the sale, at no commission
      expect(await commissions()).toMatchObject([
        { amount: "0.00", status: "pending" },
      ]);
    });

    test("an order that does not say which lines the code covers waits for review on the whole item subtotal after the discount", async () => {
      // No lines, an older payload's lines, one Halo recorded no coverage
      // for (a sales channel's order), and a line whose share of the
      // discount passes its total
      for (const [index, lines] of [
        [],
        [{ quantity: 1, total: 5000 }],
        [{ ...mixedLines[0], discountApplied: null, discountAmount: null }],
        [mixedLines[1], { ...mixedLines[0], discountAmount: 3500 }],
      ].entries()) {
        await post(
          confirmed({
            orderId: `0e7d1d7a-0000-4000-8000-0000000000b${index}`,
            lines,
          }),
        );
      }

      const rows = await conversions();
      expect(rows.map((c) => [c.base_amount, c.state, c.review_reason])).toEqual(
        Array.from({ length: 4 }, () => ["45.00", "review", "coverage_unknown"]),
      );
      for (const row of rows) expect(row.facts).not.toHaveProperty("notCovered");
      // Nothing earns until a human counts it
      expect(await commissions()).toEqual([]);
    });

    test("an order with no code, a code no partner holds, or another program's code earns nothing", async () => {
      await seedProgram(ORG, null, "MIA");

      await post(confirmed({ discountCode: null }));
      await post(confirmed({ discountCode: "HOLIDAY10" }));
      await post(confirmed({ discountCode: "mia" }));
      expect(await conversions()).toEqual([]);
    });

    test("only the program naming the store in the store's own workspace sees its orders", async () => {
      // Another workspace naming the same store, with the same code
      await seedProgram(OTHER_ORG, STORE);

      await post(confirmed({ storeId: OTHER_STORE }));
      await post(confirmed({ organizationId: "org-nobody" }));
      expect(await conversions()).toEqual([]);

      await post(confirmed());
      expect(
        (await conversions()).map((c) => [c.organization_id, c.program_id]),
      ).toEqual([[ORG, programId]]);
    });

    test("a switched-off code is kept as a late use, never credited", async () => {
      await ctx.pool.query(
        "update referral_code set active = false where id = $1",
        [codeId],
      );

      await post(confirmed());
      expect(await conversions()).toEqual([]);
      const { rows } = await ctx.pool.query(
        "select late_uses from referral_code where id = $1",
        [codeId],
      );
      expect(rows[0].late_uses).toEqual({ [ORDER]: "2026-12-21" });
    });

    describe("dated by when Halo confirmed it", () => {
      // Halo's outbox can deliver an order hours late, and Vortex stamps
      // `time` on arrival: past midnight on the partner's last day here
      const lateArrival = "2026-12-25T00:30:00.000Z";

      beforeEach(async () => {
        await ctx.pool.query(
          "update partner set ended_on = '2026-12-24' where id = $1",
          [partnerId],
        );
      });

      test("an order confirmed on the partner's last day is credited however late it arrives", async () => {
        await post({
          ...confirmed({ confirmedAt: "2026-12-24T23:50:00.000Z" }),
          time: lateArrival,
        });

        expect(await conversions()).toMatchObject([
          { occurred_on: "2026-12-24", state: "counted" },
        ]);
        const { rows } = await ctx.pool.query(
          "select late_uses from referral_code where id = $1",
          [codeId],
        );
        expect(rows[0].late_uses).toEqual({});
      });

      test("an event without its confirmation time falls back to the event time", async () => {
        await post({ ...confirmed(), time: lateArrival });
        // An unreadable one too
        await post({
          ...confirmed({
            orderId: "0e7d1d7a-0000-4000-8000-0000000000a2",
            confirmedAt: "not a time",
          }),
          time: lateArrival,
        });

        expect(await conversions()).toEqual([]);
        const { rows } = await ctx.pool.query(
          "select late_uses from referral_code where id = $1",
          [codeId],
        );
        expect(rows[0].late_uses).toEqual({
          [ORDER]: "2026-12-25",
          "0e7d1d7a-0000-4000-8000-0000000000a2": "2026-12-25",
        });
      });
    });

    test("an order before the partner started, or while they only applied, earns nothing", async () => {
      await ctx.pool.query(
        "update partner set started_on = '2027-01-01' where id = $1",
        [partnerId],
      );
      await post(confirmed());
      await ctx.pool.query(
        "update partner set started_on = '2026-12-01', status = 'applied' where id = $1",
        [partnerId],
      );
      await post(confirmed());
      expect(await conversions()).toEqual([]);
    });

    test("another currency, or a sale while the partner is paused, waits for review", async () => {
      await post(confirmed({ currency: "EUR" }));
      await ctx.pool.query(
        "update partner set status = 'paused', paused_on = '2026-12-20', pause_reason = 'Posts missing the disclosure' where id = $1",
        [partnerId],
      );
      await post(confirmed({ orderId: "0e7d1d7a-0000-4000-8000-0000000000a2" }));

      expect(
        (await conversions()).map((c) => [c.state, c.review_reason]),
      ).toEqual([
        ["review", "currency"],
        ["review", "partner_paused"],
      ]);
      expect(await commissions()).toEqual([]);
    });
  });

  describe("a cancel that arrives before its order", () => {
    const keptCancel = async () =>
      (
        await ctx.pool.query<{ cancelled_at: Date }>(
          "select cancelled_at from pending_adjustment where external_order_id = $1",
          [ORDER],
        )
      ).rows[0]?.cancelled_at.toISOString();

    test("is kept with the time Halo cancelled it", async () => {
      await post({
        ...cancelled({ cancelledAt: "2026-12-24T23:50:00.000Z" }),
        time: "2026-12-25T03:00:00.000Z",
      });
      expect(await keptCancel()).toBe("2026-12-24T23:50:00.000Z");
    });

    test("is kept with the event time when it names none", async () => {
      await post({ ...cancelled(), time: "2026-12-25T03:00:00.000Z" });
      expect(await keptCancel()).toBe("2026-12-25T03:00:00.000Z");
    });
  });

  describe("cancels and refunds", () => {
    beforeEach(async () => {
      await post(confirmed());
    });

    test("a cancel excludes the conversion and reverses its commission, once", async () => {
      await post(cancelled());
      await post(cancelled());

      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "cancelled" },
      ]);
      expect(await commissions()).toEqual([
        {
          amount: "9.00",
          status: "reversed",
          hold_until: "2027-01-20",
          reversal_reason: "refund",
        },
      ]);
    });

    test("a partial refund of a paid commission reverses just the difference", async () => {
      await ctx.pool.query("delete from commission");
      await ctx.pool.query("delete from conversion");
      await post(pureOrder());
      const payout = await one(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on) values ($1, $2, 9.00, 'USD', '2027-01-25') returning id",
        [ORG, partnerId],
      );
      await ctx.pool.query(
        "update commission set status = 'paid', approved_at = now(), paid_at = now(), payout_id = $1",
        [payout],
      );

      // $10.00 of the $45.00 paid for the covered item alone refunded
      await post(refunded({ refundedAmount: 1000, full: false }));
      expect(await commissions()).toMatchObject([
        { amount: "7.00", status: "paid" },
        { amount: "2.00", status: "reversed", reversal_reason: "refund" },
      ]);
    });

    test("a full refund claws back a paid commission", async () => {
      const payout = await one(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on) values ($1, $2, 9.00, 'USD', '2027-01-25') returning id",
        [ORG, partnerId],
      );
      await ctx.pool.query(
        "update commission set status = 'paid', approved_at = now(), paid_at = now(), payout_id = $1",
        [payout],
      );

      await post(refunded());
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "refunded" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "refund" },
      ]);
    });

    test("a partial refund of an order for covered items alone earns on what is left, and the full one excludes it", async () => {
      await ctx.pool.query("delete from commission");
      await ctx.pool.query("delete from conversion");
      await post(pureOrder());

      // $10.00 of the $45.00 paid refunded: $35.00 of the base is left
      await post(refunded({ refundedAmount: 1000, full: false }));
      await post(refunded({ refundedAmount: 1000, full: false }));
      expect(await conversions()).toMatchObject([
        { state: "counted", review_reason: null, base_amount: "35.00" },
      ]);
      expect(await commissions()).toEqual([
        {
          amount: "7.00",
          status: "pending",
          hold_until: "2027-01-20",
          reversal_reason: null,
        },
      ]);

      await post(refunded({ refundedAmount: 4500, full: true }));
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "refunded" },
      ]);
    });

    test("a partial refund of an order with shipping and tax waits for review", async () => {
      // $10.00 of the $55.12 paid refunded: it may have been shipping or tax
      await post(refunded({ refundedAmount: 1000, full: false }));
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "refunded", base_amount: "45.00" },
      ]);
      expect(await commissions()).toMatchObject([
        { amount: "9.00", status: "reversed", reversal_reason: "refund" },
      ]);
    });

    describe("on an order with items the code does not cover", () => {
      // $40.00 covered, $60.00 not, $100.00 paid, nothing else on it
      const mixedOrder = () =>
        confirmed({
          subtotal: 10000,
          discountTotal: 0,
          shippingTotal: 0,
          taxTotal: 0,
          total: 10000,
          lines: [
            {
              productId: "a3c0e3f1-0000-4000-8000-0000000000c1",
              quantity: 1,
              total: 4000,
              discountApplied: true,
              discountAmount: 0,
            },
            {
              productId: "a3c0e3f1-0000-4000-8000-0000000000c2",
              quantity: 1,
              total: 6000,
              discountApplied: false,
              discountAmount: 0,
            },
          ],
        });

      beforeEach(async () => {
        await ctx.pool.query("delete from commission");
        await ctx.pool.query("delete from conversion");
        await post(mixedOrder());
      });

      for (const [item, refundedAmount] of [
        ["uncovered", 6000],
        ["covered", 4000],
      ] as const)
        test(`refunding the ${item} item holds the sale for review instead of spreading the refund`, async () => {
          await post(refunded({ refundedAmount, full: false }));
          expect(await conversions()).toMatchObject([
            {
              state: "review",
              review_reason: "refunded",
              base_amount: "40.00",
            },
          ]);
          expect(await commissions()).toMatchObject([
            { amount: "8.00", status: "reversed", reversal_reason: "refund" },
          ]);
        });

      test("the owner counts it on the covered total left after the refund", async () => {
        await post(refunded({ refundedAmount: 6000, full: false }));
        const [{ id }] = (
          await ctx.pool.query<{ id: string }>("select id from conversion")
        ).rows as [{ id: string }];

        await resolveConversion(ctx.db, ORG, {
          conversionId: id,
          decision: "COUNT",
          baseAmount: "40.00",
          decidedBy: "user-owner",
        });
        expect(await conversions()).toMatchObject([
          { state: "counted", base_amount: "40.00" },
        ]);
        expect(await commissions()).toMatchObject([
          { amount: "8.00", status: "pending", reversal_reason: null },
        ]);
      });

      test("a full refund still excludes it", async () => {
        await post(refunded({ refundedAmount: 10000, full: true }));
        expect(await conversions()).toMatchObject([
          { state: "excluded", review_reason: "refunded" },
        ]);
      });
    });

    test("past its hold, the commission is approved without asking Etsy", async () => {
      const check = async () => {
        throw new Error("a Halo order is never checked with Etsy");
      };
      const { result } = await approveCommissions(
        // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
        ctx.db as any,
        { organizationId: ORG, programId, asOf: "2027-01-20" },
        check,
      );

      expect(result).toEqual({ approvedCount: 1, approvedAmount: "9.00" });
      expect(await commissions()).toMatchObject([{ status: "approved" }]);
    });

    test("a refund or cancel for a store no program names changes nothing", async () => {
      await post(refunded({ storeId: OTHER_STORE }));
      await post(cancelled({ organizationId: OTHER_ORG }));
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });

    test("a refund Halo sends without its store or workspace still undoes the sale", async () => {
      await post(
        refunded({
          storeId: null,
          organizationId: null,
          refundedAmount: 1000,
          full: false,
        }),
      );
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "refunded" },
      ]);

      // Naming its workspace, the sale is looked up there
      await post(refunded({ storeId: null }));
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "refunded" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "refund" },
      ]);
    });

    test("a refund without its store never reaches another workspace's sale", async () => {
      await post(refunded({ storeId: null, organizationId: OTHER_ORG }));
      expect(await conversions()).toMatchObject([{ state: "counted" }]);

      // An order no workspace recorded changes nothing
      const res = await post(
        refunded({
          storeId: null,
          organizationId: null,
          orderId: "0e7d1d7a-0000-4000-8000-0000000000ff",
        }),
      );
      expect(res.status).toBe(200);
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });

    test("a chargeback holds the order while open, and a lost one excludes it", async () => {
      await post(disputed("needs_response", "2027-01-05T10:00:00.000Z"));
      expect(await conversions()).toMatchObject([
        { state: "review", review_reason: "disputed" },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "reversed", reversal_reason: "chargeback" },
      ]);

      await post(disputed("lost", "2027-01-20T10:00:00.000Z"));
      // An older report after it changes nothing
      await post(disputed("under_review", "2027-01-10T10:00:00.000Z"));
      expect(await conversions()).toMatchObject([
        { state: "excluded", review_reason: "disputed" },
      ]);
    });

    test("a won chargeback counts the order again", async () => {
      await post(disputed("needs_response", "2027-01-05T10:00:00.000Z"));
      await post(disputed("won", "2027-01-20T10:00:00.000Z"));
      expect(await conversions()).toMatchObject([
        { state: "counted", review_reason: null },
      ]);
      expect(await commissions()).toMatchObject([
        { status: "pending", amount: "9.00" },
      ]);
    });

    test("a chargeback for a store no program names changes nothing", async () => {
      await post(
        disputed("lost", "2027-01-20T10:00:00.000Z", { storeId: OTHER_STORE }),
      );
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });

    test("other Halo events are acked without effect", async () => {
      const res = await post(event("halo.order.completed", { orderId: ORDER }));
      expect(res.status).toBe(200);
      expect(await conversions()).toMatchObject([{ state: "counted" }]);
    });
  });
});
