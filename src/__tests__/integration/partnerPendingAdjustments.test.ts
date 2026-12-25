import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { createHaloPartnersWebhook } from "lib/partners/haloPartnersWebhook";
import { createOmniPartnersWebhook } from "lib/partners/omniPartnersWebhook";
import { prunePendingAdjustments } from "lib/partners/pendingStore";
import { setupTestContext } from "test/setup/testContext";

/**
 * Refunds, chargebacks and cancellations that arrive before their sale is
 * recorded (a paid event Stripe retries hours later, a Halo confirmation
 * held up) are kept and applied when the sale arrives, so every ordering
 * ends exactly as the in-order one does. A kept report never credits
 * anything on its own, and one no sale claims in time is ignored and pruned
 */

const OMNI_SECRET = "test-omni-partners-secret";
const HALO_SECRET = "test-halo-partners-secret";
const OMNI_ORG = "org-pending-omni";
const HALO_ORG = "org-pending-halo";
const OTHER_ORG = "org-pending-other";
const USER = "gatekeeper-user-pending";
const STORE = "8bed502c-0000-4000-8000-0000000000f1";

const sign = (secret: string, body: string) =>
  createHmac("sha256", secret).update(body).digest("hex");

const event = (
  type: string,
  data: Record<string, unknown>,
  time = "2026-12-21T12:00:00.000Z",
) => ({
  specversion: "1.0",
  type,
  source: type.startsWith("halo.") ? "omni.halo" : "omni.aether",
  id: crypto.randomUUID(),
  time,
  data,
});

type Event = ReturnType<typeof event>;

/** One scenario's events, built for the order id it runs on */
type Scenario = (orderId: string) => {
  sale: Event;
  reports: Event[];
};

const T1 = "2027-01-05T10:00:00.000Z";
const T2 = "2027-01-10T10:00:00.000Z";
const T3 = "2027-01-20T10:00:00.000Z";

// Omni invoices: $29.00 commissionable, $31.90 charged
const invoicePaid = (invoiceId: string) =>
  event("aether.invoice.paid", {
    invoiceId,
    entityType: "organization",
    entityId: "org-customer",
    ownerUserId: USER,
    commissionableAmount: 2900,
    currency: "USD",
    paidAt: "2027-01-03T15:00:00.000Z",
  });

const invoiceRefunded = (
  invoiceId: string,
  amountRefunded: number,
  fullyRefunded = amountRefunded >= 3190,
  amountCharged = 3190,
) =>
  event("aether.invoice.refunded", {
    invoiceId,
    amountRefunded,
    amountCharged,
    currency: "USD",
    fullyRefunded,
  });

// A refund on a $29.00 charge: the invoice paid for its plan lines alone
const pureInvoiceRefunded = (invoiceId: string, amountRefunded: number) =>
  invoiceRefunded(invoiceId, amountRefunded, amountRefunded >= 2900, 2900);

const invoiceDisputed = (
  invoiceId: string,
  status: string,
  time: string,
  disputeId = "dp_1",
) =>
  event(
    "aether.invoice.disputed",
    {
      invoiceId,
      disputeId,
      status,
      amountDisputed: 3190,
      currency: "USD",
    },
    time,
  );

// Halo orders: $50.00 of items, $5.00 off, $55.12 paid
const orderConfirmed = (orderId: string) =>
  event("halo.order.confirmed", {
    orderId,
    storeId: STORE,
    organizationId: HALO_ORG,
    currency: "USD",
    subtotal: 5000,
    discountTotal: 500,
    shippingTotal: 599,
    taxTotal: 413,
    total: 5512,
    lines: [{ total: 5000, discountApplied: true, discountAmount: 500 }],
    discountCode: "JANE",
  });

const orderCancelled = (orderId: string) =>
  event("halo.order.cancelled", {
    orderId,
    storeId: STORE,
    organizationId: HALO_ORG,
  });

const orderRefunded = (orderId: string, refundedAmount: number) =>
  event("halo.payment.refunded", {
    orderId,
    storeId: STORE,
    organizationId: HALO_ORG,
    refundedAmount,
    currency: "USD",
    full: refundedAmount >= 5512,
  });

const orderDisputed = (orderId: string, status: string, time: string) =>
  event(
    "halo.payment.disputed",
    {
      orderId,
      storeId: STORE,
      organizationId: HALO_ORG,
      disputeId: "dp_1",
      status,
      amountDisputed: 5512,
      currency: "USD",
    },
    time,
  );

describe("refunds and chargebacks that arrive before their sale", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedProgram = async (org: string, store: string | null) => {
    const program = await one(
      "insert into partner_program (organization_id, name, recurring_months, link_site, halo_store_id) values ($1, 'Creators', 12, $2, $3) returning id",
      [org, store ? null : "https://omni.dev", store],
    );
    const person = await one(
      "insert into person (organization_id, first_name) values ($1, 'Jane') returning id",
      [org],
    );
    const partner = await one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-12-01') returning id",
      [org, program, person],
    );
    await one(
      "insert into referral_code (organization_id, partner_id, code, channel) values ($1, $2, 'JANE', $3) returning id",
      [org, partner, store ? "halo" : "etsy"],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.2, '2026-12-01')",
      [org, program],
    );
  };

  beforeEach(async () => {
    await seedProgram(OMNI_ORG, null);
    await seedProgram(HALO_ORG, STORE);
    await ctx.pool.query(
      "insert into referral (organization_id, user_id, partner_id, referral_code_id, code, referred_at) select organization_id, $2, partner_id, id, 'jane', '2026-12-15' from referral_code where organization_id = $1",
      [OMNI_ORG, USER],
    );
  });

  const post = async (body: Event) => {
    const raw = JSON.stringify(body);
    const halo = body.type.startsWith("halo.");
    const secret = halo ? HALO_SECRET : OMNI_SECRET;
    const app = halo
      ? createHaloPartnersWebhook({
          // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
          db: ctx.db as any,
          webhookSecret: secret,
        })
      : createOmniPartnersWebhook({
          // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
          db: ctx.db as any,
          webhookSecret: secret,
          organizationId: OMNI_ORG,
          excludedWorkspaceIds: () => new Set(),
        });
    const res = await app.handle(
      new Request(
        `http://localhost/webhooks/${halo ? "halo" : "omni"}-partners`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-vortex-signature": sign(secret, raw),
          },
          body: raw,
        },
      ),
    );
    expect(res.status).toBe(200);
  };

  /** A sale's end state: its conversion and its commissions, oldest first */
  const outcome = async (orderId: string) => {
    const conversion = (
      await ctx.pool.query(
        `select id, state, review_reason, base_amount::text, facts
           from conversion where external_order_id = $1`,
        [orderId],
      )
    ).rows[0];
    if (!conversion) return null;

    const commissions = (
      await ctx.pool.query(
        `select amount::text, status, reversal_reason
           from commission where conversion_id = $1 order by created_at, amount`,
        [conversion.id],
      )
    ).rows;
    const { id: _id, ...rest } = conversion;

    return { ...rest, commissions };
  };

  const pendingRows = async () =>
    (await ctx.pool.query("select * from pending_adjustment")).rows;

  /**
   * Run a scenario in order on one order id and with the sale last on
   * another, returning both end states
   */
  const both = async (scenario: Scenario, [inOrder, outOfOrder]: string[]) => {
    const a = scenario(inOrder!);
    await post(a.sale);
    for (const report of a.reports) await post(report);

    const b = scenario(outOfOrder!);
    for (const report of b.reports) await post(report);
    expect(await outcome(outOfOrder!)).toBeNull();
    await post(b.sale);

    return { inOrder: await outcome(inOrder!), outOfOrder: await outcome(outOfOrder!) };
  };

  describe("Omni invoices", () => {
    const ids = ["in_a", "in_b"];

    test("a full refund before the paid invoice excludes it", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({ sale: invoicePaid(id), reports: [invoiceRefunded(id, 3190)] }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "excluded",
        review_reason: "refunded",
        commissions: [{ amount: "5.80", status: "reversed", reversal_reason: "refund" }],
      });
      expect(await pendingRows()).toEqual([]);
    });

    test("a partial refund before the paid invoice earns on what is left", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({ sale: invoicePaid(id), reports: [pureInvoiceRefunded(id, 1000)] }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      // $10.00 of the $29.00 charge refunded: the base earns on $19.00
      expect(outOfOrder).toMatchObject({
        state: "counted",
        base_amount: "19.00",
        commissions: [{ amount: "3.80", status: "pending" }],
      });
    });

    test("a partial refund before the paid invoice for more than its plan lines holds it for review", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({ sale: invoicePaid(id), reports: [invoiceRefunded(id, 1000)] }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "review",
        review_reason: "refunded",
        base_amount: "29.00",
        commissions: [{ amount: "5.80", status: "reversed", reversal_reason: "refund" }],
      });
    });

    test("partial refunds arriving newest first keep the larger one", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [pureInvoiceRefunded(id, 2000), pureInvoiceRefunded(id, 1000)],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ base_amount: "9.00" });
    });

    test("a full refund kept stays full when an older partial one follows", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [invoiceRefunded(id, 3190), invoiceRefunded(id, 1000)],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ state: "excluded" });
    });

    test("an open chargeback before the paid invoice holds it for review", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [invoiceDisputed(id, "needs_response", T1)],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "review",
        review_reason: "disputed",
        commissions: [{ status: "reversed", reversal_reason: "chargeback" }],
      });
    });

    test("a lost chargeback before the paid invoice excludes it", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [
            invoiceDisputed(id, "needs_response", T1),
            invoiceDisputed(id, "lost", T2),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "excluded",
        review_reason: "disputed",
      });
    });

    test("a won chargeback reported before the open one still counts the invoice", async () => {
      // Reports of one dispute arriving newest first: the older one never wins
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [
            invoiceDisputed(id, "won", T2),
            invoiceDisputed(id, "needs_response", T1),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "counted",
        review_reason: null,
        commissions: [{ amount: "5.80", status: "pending" }],
      });
    });

    test("an open chargeback, then a won one, before the paid invoice counts it", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [
            invoiceDisputed(id, "needs_response", T1),
            invoiceDisputed(id, "won", T2),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ state: "counted" });
    });

    test("a closed chargeback is never reopened by a later report kept before the sale", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [
            invoiceDisputed(id, "lost", T1),
            invoiceDisputed(id, "needs_response", T2),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ state: "excluded" });
    });

    test("two chargebacks before the paid invoice apply in the order reported", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [
            invoiceDisputed(id, "needs_response", T1, "dp_1"),
            invoiceDisputed(id, "warning_needs_response", T2, "dp_2"),
            invoiceDisputed(id, "won", T3, "dp_1"),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      // dp_2 is still open
      expect(outOfOrder).toMatchObject({ state: "review" });
    });

    test("a partial refund and an open chargeback before the paid invoice", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: invoicePaid(id),
          reports: [
            pureInvoiceRefunded(id, 1000),
            invoiceDisputed(id, "needs_response", T1),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "review",
        base_amount: "19.00",
      });
    });

    test("a refund before the sale and a chargeback after it", async () => {
      await post(invoiceRefunded("in_a", 1000));
      await post(invoicePaid("in_a"));
      await post(invoiceDisputed("in_a", "lost", T1));

      await post(invoicePaid("in_b"));
      await post(invoiceRefunded("in_b", 1000));
      await post(invoiceDisputed("in_b", "lost", T1));

      expect(await outcome("in_a")).toEqual(await outcome("in_b"));
      expect(await outcome("in_a")).toMatchObject({ state: "excluded" });
    });

    test("the paid invoice delivered again changes nothing", async () => {
      await post(invoiceRefunded("in_a", 1000));
      await post(invoicePaid("in_a"));
      const first = await outcome("in_a");

      await post(invoicePaid("in_a"));
      expect(await outcome("in_a")).toEqual(first);
      expect(await pendingRows()).toEqual([]);
    });

    test("a kept refund credits nothing on its own", async () => {
      await post(invoiceRefunded("in_never_paid", 3190));
      await post(invoiceDisputed("in_never_paid", "lost", T1));

      expect(await outcome("in_never_paid")).toBeNull();
      expect(
        (await ctx.pool.query("select count(*)::int as n from commission"))
          .rows[0].n,
      ).toBe(0);
      expect(await pendingRows()).toMatchObject([
        {
          organization_id: OMNI_ORG,
          channel: "omni",
          external_order_id: "in_never_paid",
          refund: { amountRefunded: 3190, fullyRefunded: true },
          disputes: { dp_1: { status: "lost", reportedAt: T1 } },
        },
      ]);
    });

    test("an expired kept refund is ignored, and pruned", async () => {
      await post(invoiceRefunded("in_a", 3190));
      await ctx.pool.query(
        "update pending_adjustment set updated_at = now() - interval '31 days'",
      );
      await post(invoiceRefunded("in_stale", 3190));
      await ctx.pool.query(
        "update pending_adjustment set updated_at = now() - interval '31 days' where external_order_id = 'in_stale'",
      );

      await post(invoicePaid("in_a"));
      expect(await outcome("in_a")).toMatchObject({
        state: "counted",
        commissions: [{ amount: "5.80", status: "pending" }],
      });

      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      expect(await prunePendingAdjustments(ctx.db as any)).toBe(1);
      expect(await pendingRows()).toEqual([]);
    });

    test("an expired kept refund is replaced by a fresh report, not merged", async () => {
      await post(invoiceDisputed("in_a", "lost", T1));
      await ctx.pool.query(
        "update pending_adjustment set updated_at = now() - interval '31 days'",
      );
      await post(invoiceRefunded("in_a", 1000));

      expect(await pendingRows()).toMatchObject([
        { refund: { amountRefunded: 1000 }, disputes: {} },
      ]);
    });
  });

  describe("Halo orders", () => {
    const ids = [
      "0e7d1d7a-0000-4000-8000-0000000000f1",
      "0e7d1d7a-0000-4000-8000-0000000000f2",
    ];

    test("a cancellation before the confirmation excludes the order", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({ sale: orderConfirmed(id), reports: [orderCancelled(id)] }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "excluded",
        review_reason: "cancelled",
        commissions: [{ amount: "9.00", status: "reversed" }],
      });
    });

    test("a full refund before the confirmation excludes the order", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({ sale: orderConfirmed(id), reports: [orderRefunded(id, 5512)] }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ state: "excluded", review_reason: "refunded" });
    });

    test("a partial refund before the confirmation of an order with shipping and tax holds it for review", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({ sale: orderConfirmed(id), reports: [orderRefunded(id, 1000)] }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({
        state: "review",
        review_reason: "refunded",
        base_amount: "45.00",
      });
    });

    test("a chargeback before the confirmation holds, then excludes, the order", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: orderConfirmed(id),
          reports: [
            orderDisputed(id, "needs_response", T1),
            orderDisputed(id, "lost", T2),
          ],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ state: "excluded", review_reason: "disputed" });
    });

    test("a cancellation and a refund before the confirmation", async () => {
      const { inOrder, outOfOrder } = await both(
        (id) => ({
          sale: orderConfirmed(id),
          reports: [orderCancelled(id), orderRefunded(id, 5512)],
        }),
        ids,
      );

      expect(outOfOrder).toEqual(inOrder);
      expect(outOfOrder).toMatchObject({ state: "excluded", review_reason: "cancelled" });
    });

    test("a report kept in one workspace never reaches another's sale", async () => {
      await post({
        ...orderRefunded(ids[0]!, 5512),
        data: { ...orderRefunded(ids[0]!, 5512).data, organizationId: OTHER_ORG },
      });
      // No program in that workspace names the store: nothing is kept
      expect(await pendingRows()).toEqual([]);

      await ctx.pool.query(
        "insert into pending_adjustment (organization_id, channel, external_order_id, cancelled_at) values ($1, 'halo', $2, now())",
        [OTHER_ORG, ids[0]],
      );
      await post(orderConfirmed(ids[0]!));
      expect(await outcome(ids[0]!)).toMatchObject({ state: "counted" });
    });
  });
});
