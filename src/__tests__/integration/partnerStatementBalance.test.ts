import { describe, expect, test } from "bun:test";

import { recordChannelDispute } from "lib/partners/disputes";
import { commissionCents } from "lib/partners/engine";
import { resolveConversion } from "lib/partners/ledger";
import { payoutStatementLines } from "lib/partners/notify";
import {
  recordChannelRefund,
  recordInvoicePaid,
  recordReferral,
} from "lib/partners/omniReferrals";
import {
  approveCommissions,
  partnerStatements,
  recordPayout,
} from "lib/partners/payouts";
import { hashEmail } from "lib/partners/recurring";
import { setupTestContext } from "test/setup/testContext";

/**
 * Every payment comes with a statement listing what it covers and what it
 * takes off, and those lines add up to the amount sent. Checked on a worked
 * example of a chargeback on a paid commission, then across random
 * sequences of sales, approvals, payments, chargebacks (open, won, lost)
 * and refunds against a model of what the partner has earned
 */

const ORG = "org-partner-statement-balance";
const USER = "user-statement-balance";
const RATE = 0.2;

describe("partner statements add up", () => {
  const ctx = setupTestContext();

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /** An Omni program (flat 20%, no hold, no minimum) and Jane, who referred USER */
  const seedProgram = async () => {
    const programId = await one(
      "insert into partner_program (organization_id, name, recurring_months, link_site, hold_days, minimum_payout) values ($1, 'Omni creators', 12, 'https://omni.dev', 0, 0) returning id",
      [ORG],
    );
    const person = await one(
      "insert into person (organization_id, first_name, emails) values ($1, 'Jane', $2) returning id",
      [ORG, ["jane@example.com"]],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status, agreement_signed_on) values ($1, $2, $3, '2026-01-01', 'received', '2026-01-01') returning id",
      [ORG, programId, person],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE')",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, $3, '2026-01-01')",
      [ORG, programId, RATE],
    );
    const referral = await recordReferral(ctx.db, ORG, {
      userId: USER,
      codes: ["jane"],
      emailSha256: hashEmail("customer@example.com"),
      referredAt: "2026-01-15T09:00:00.000Z",
    });
    expect(referral.outcome).toBe("credited");

    return { programId, partnerId };
  };

  /** Drives the ledger through its real entry points */
  const ledger = ({ programId, partnerId }: { programId: string; partnerId: string }) => {
    let reports = 0;
    const reportedAt = () =>
      new Date(Date.UTC(2026, 11, 1) + ++reports * 60_000).toISOString();

    return {
      sale: (invoiceId: string, day: number, baseCents: number) =>
        recordInvoicePaid(ctx.db, ORG, {
          invoiceId,
          ownerUserId: USER,
          commissionableAmount: baseCents,
          currency: "USD",
          paidAt: new Date(Date.UTC(2026, 1, 1) + day * 86_400_000).toISOString(),
        }),
      approve: () =>
        approveCommissions(ctx.db, {
          organizationId: ORG,
          programId,
          asOf: "2027-06-01",
        }),
      pay: () =>
        recordPayout(ctx.db, ORG, {
          partnerId,
          paidOn: "2027-06-01",
          disclosureChecked: true,
          recordedBy: null,
        }),
      dispute: (invoiceId: string, disputeId: string, status: string) =>
        recordChannelDispute(ctx.db, ORG, {
          channel: "omni",
          externalOrderId: invoiceId,
          disputeId,
          status,
          amountDisputed: 1000,
          currency: "USD",
          reportedAt: reportedAt(),
        }),
      refund: (invoiceId: string, chargedCents: number) =>
        recordChannelRefund(ctx.db, ORG, {
          channel: "omni",
          externalOrderId: invoiceId,
          amountRefunded: chargedCents,
          amountCharged: chargedCents,
          currency: "USD",
          fullyRefunded: true,
        }),
      /** Partly refunded when what was charged is unknown: held for review */
      partialRefund: (invoiceId: string, refundedCents: number) =>
        recordChannelRefund(ctx.db, ORG, {
          channel: "omni",
          externalOrderId: invoiceId,
          amountRefunded: refundedCents,
          amountCharged: 0,
          currency: "USD",
          fullyRefunded: false,
        }),
      /** The owner counts a sale held for review on the base left */
      count: async (invoiceId: string, baseCents: number) => {
        const { rows } = await ctx.pool.query<{ id: string }>(
          "select id from conversion where external_order_id = $1",
          [invoiceId],
        );
        return resolveConversion(ctx.db, ORG, {
          conversionId: rows[0]!.id,
          decision: "COUNT",
          baseAmount: (baseCents / 100).toFixed(2),
          decidedBy: "user-owner",
        });
      },
      owedCents: async () =>
        Math.round(
          Number(
            (await partnerStatements(ctx.db, ORG, programId, "2027-06-01"))[0]!
              .owed,
          ) * 100,
        ),
    };
  };

  const amountCents = async (payoutId: string) =>
    Math.round(
      Number(
        (
          await ctx.pool.query<{ amount: string }>(
            "select amount from payout where id = $1",
            [payoutId],
          )
        ).rows[0]!.amount,
      ) * 100,
    );

  /** A payment's statement lines, checked to add up to what it sent */
  const statementOf = async (payoutId: string) => {
    const lines = await payoutStatementLines(ctx.db, payoutId);
    const covered = lines.orders.reduce((s, o) => s + o.commissionCents, 0);
    const takenOff = lines.clawbacks.reduce((s, c) => s + c.commissionCents, 0);

    expect(covered - takenOff).toBe(await amountCents(payoutId));

    return lines;
  };

  describe("a chargeback on a commission already paid", () => {
    // A earns $10 (a $50 invoice), B $30 (a $150 invoice)
    const paidThenDisputed = async () => {
      const l = ledger(await seedProgram());
      await l.sale("in_a", 1, 5000);
      await l.approve();
      const p1 = await l.pay();
      await l.dispute("in_a", "dp_a", "needs_response");
      await l.sale("in_b", 2, 15000);
      await l.approve();
      expect(await l.owedCents()).toBe(2000);

      const p2 = await l.pay();
      return { l, p1, p2 };
    };

    test("is taken off the next payment, which covers the sale it pays for", async () => {
      const { p1, p2 } = await paidThenDisputed();

      expect(await amountCents(p1.payoutId)).toBe(1000);
      expect(await amountCents(p2.payoutId)).toBe(2000);
      const lines = await statementOf(p2.payoutId);
      expect(lines.orders.map((o) => [o.orderNumber, o.commissionCents])).toEqual([
        ["in_b", 3000],
      ]);
      expect(
        lines.clawbacks.map((c) => [c.orderNumber, c.commissionCents, c.reason]),
      ).toEqual([["in_a", 1000, "chargeback"]]);
    });

    test("lost later, it is not taken off again", async () => {
      const { l } = await paidThenDisputed();

      await l.dispute("in_a", "dp_a", "lost");
      expect(await l.owedCents()).toBe(0);

      await l.sale("in_c", 3, 2500);
      await l.approve();
      const p3 = await l.pay();
      const lines = await statementOf(p3.payoutId);
      expect(await amountCents(p3.payoutId)).toBe(500);
      expect(lines.orders.map((o) => o.orderNumber)).toEqual(["in_c"]);
      expect(lines.clawbacks).toEqual([]);
    });

    test("won later, its commission is paid again on the next payment", async () => {
      const { l } = await paidThenDisputed();

      await l.dispute("in_a", "dp_a", "won");
      expect(await l.owedCents()).toBe(1000);

      const p3 = await l.pay();
      const lines = await statementOf(p3.payoutId);
      expect(lines.orders.map((o) => [o.orderNumber, o.commissionCents])).toEqual([
        ["in_a", 1000],
      ]);
      expect(lines.clawbacks).toEqual([]);
    });

    test("won before the next payment, both show on it and cancel out", async () => {
      const l = ledger(await seedProgram());
      await l.sale("in_a", 1, 5000);
      await l.approve();
      await l.pay();
      await l.dispute("in_a", "dp_a", "needs_response");
      await l.dispute("in_a", "dp_a", "won");
      await l.sale("in_b", 2, 15000);
      await l.approve();

      const p2 = await l.pay();
      expect(await amountCents(p2.payoutId)).toBe(3000);
      const lines = await statementOf(p2.payoutId);
      expect(lines.orders.map((o) => o.orderNumber)).toEqual(["in_a", "in_b"]);
      expect(lines.clawbacks.map((c) => c.orderNumber)).toEqual(["in_a"]);
    });
  });

  describe("a paid commission whose sale goes to review", () => {
    test("is taken off the next payment once, and paid again on its new base when counted", async () => {
      const l = ledger(await seedProgram());
      await l.sale("in_a", 1, 5000);
      await l.approve();
      await l.pay();

      // What was charged is unknown, so the owner decides what is left
      expect((await l.partialRefund("in_a", 2000)).outcome).toBe("review");
      expect(await l.owedCents()).toBe(-1000);

      await l.sale("in_b", 2, 15000);
      await l.approve();
      const p2 = await l.pay();
      expect(await amountCents(p2.payoutId)).toBe(2000);
      const held = await statementOf(p2.payoutId);
      expect(held.orders.map((o) => o.orderNumber)).toEqual(["in_b"]);
      expect(
        held.clawbacks.map((c) => [c.orderNumber, c.commissionCents, c.reason]),
      ).toEqual([["in_a", 1000, "refund"]]);

      // Counted on $30 left: earns $6 again at the rate it was paid at
      await l.count("in_a", 3000);
      expect(await l.owedCents()).toBe(600);
      const p3 = await l.pay();
      const counted = await statementOf(p3.payoutId);
      expect(counted.orders.map((o) => [o.orderNumber, o.commissionCents])).toEqual([
        ["in_a", 600],
      ]);
      expect(counted.clawbacks).toEqual([]);
    });
  });

  /** Deterministic pseudo-random numbers in [0, 1), from a seed */
  const random = (seed: number) => {
    let t = seed >>> 0;
    return () => {
      t = (t + 0x6d2b79f5) >>> 0;
      let r = Math.imul(t ^ (t >>> 15), 1 | t);
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
      return ((r ^ (r >>> 14)) >>> 0) / 4_294_967_296;
    };
  };

  /** What the model expects of one sale */
  interface Sale {
    id: string;
    baseCents: number;
    commissionCents: number;
    /** Its commission is approved (or will be again once a dispute is won) */
    approved: boolean;
    paid: boolean;
    disputes: number;
    open: boolean;
    lost: boolean;
    refunded: boolean;
    /** Held for review after a partial refund of an unknown charge */
    review: boolean;
    partlyRefunded: boolean;
  }

  const counted = (s: Sale) =>
    !s.open && !s.lost && !s.refunded && !s.review;
  const earning = (s: Sale) => counted(s) && s.approved;

  test.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "across random events (seed %i), every statement adds up and the balance matches",
    async (seed) => {
      const next = random(seed);
      const pick = <T>(items: T[]): T | undefined =>
        items[Math.floor(next() * items.length)];
      const l = ledger(await seedProgram());
      const sales: Sale[] = [];
      const net = new Map<string, number>();
      let sentCents = 0;
      let payments = 0;

      const earnedCents = () =>
        sales.filter(earning).reduce((sum, s) => sum + s.commissionCents, 0);

      const approve = async () => {
        await l.approve();
        for (const s of sales) if (counted(s)) s.approved = true;
      };

      const pay = async () => {
        const owed = earnedCents() - sentCents;
        if (owed <= 0) {
          await expect(l.pay()).rejects.toMatchObject({ code: "NOTHING_OWED" });
          return;
        }

        const { payoutId } = await l.pay();
        expect(await amountCents(payoutId)).toBe(owed);
        sentCents += owed;
        payments++;

        const lines = await statementOf(payoutId);
        for (const o of lines.orders)
          net.set(o.orderNumber, (net.get(o.orderNumber) ?? 0) + o.commissionCents);
        for (const c of lines.clawbacks)
          net.set(c.orderNumber, (net.get(c.orderNumber) ?? 0) - c.commissionCents);
        for (const s of sales) if (earning(s)) s.paid = true;

        // Once paid up, each sale has been paid for exactly once if it still
        // earns, and not at all otherwise: nothing netted twice
        for (const s of sales)
          expect([s.id, net.get(s.id) ?? 0]).toEqual([
            s.id,
            earning(s) ? s.commissionCents : 0,
          ]);
      };

      // The running balance: what it has earned less what was sent
      const checkBalance = async () =>
        expect(await l.owedCents()).toBe(earnedCents() - sentCents);

      for (let step = 0; step < 45; step++) {
        const roll = next();
        const open = sales.filter((s) => s.open);
        const disputable = sales.filter(counted);

        if (roll < 0.22 || !sales.length) {
          const baseCents = 500 + Math.floor(next() * 9500);
          const sale: Sale = {
            id: `in_${sales.length + 1}`,
            baseCents,
            commissionCents: commissionCents(baseCents, RATE),
            approved: false,
            paid: false,
            disputes: 0,
            open: false,
            lost: false,
            refunded: false,
            review: false,
            partlyRefunded: false,
          };
          expect((await l.sale(sale.id, sales.length + 1, baseCents)).outcome).toBe(
            "credited",
          );
          sales.push(sale);
        } else if (roll < 0.35) {
          await approve();
        } else if (roll < 0.53) {
          await pay();
        } else if (roll < 0.65) {
          const s = pick(disputable);
          if (s) {
            s.disputes++;
            await l.dispute(s.id, `dp_${s.id}_${s.disputes}`, "needs_response");
            s.open = true;
            // A paid commission comes back approved if won; any other reopens pending
            s.approved = s.paid;
            s.paid = false;
          }
        } else if (roll < 0.73) {
          const s = pick(open);
          if (s) {
            await l.dispute(s.id, `dp_${s.id}_${s.disputes}`, "won");
            s.open = false;
          }
        } else if (roll < 0.79) {
          const s = pick(open);
          if (s) {
            await l.dispute(s.id, `dp_${s.id}_${s.disputes}`, "lost");
            s.open = false;
            s.lost = true;
          }
        } else if (roll < 0.85) {
          const s = pick(sales.filter((x) => !x.lost && !x.refunded));
          if (s) {
            await l.refund(s.id, s.baseCents);
            s.refunded = true;
            s.paid = false;
          }
        } else if (roll < 0.93) {
          const s = pick(sales.filter((x) => counted(x) && !x.partlyRefunded));
          if (s) {
            await l.partialRefund(s.id, Math.floor(s.baseCents / 2));
            s.partlyRefunded = true;
            s.review = true;
            // Like a dispute: a paid commission comes back approved once
            // counted again; any other reopens pending
            s.approved = s.paid;
            s.paid = false;
          }
        } else {
          const s = pick(sales.filter((x) => x.review && !x.refunded));
          if (s) {
            const baseCents = s.baseCents - Math.floor(s.baseCents / 2);
            await l.count(s.id, baseCents);
            s.review = false;
            s.baseCents = baseCents;
            s.commissionCents = commissionCents(baseCents, RATE);
          }
        }

        await checkBalance();
      }

      // Settle up: every open dispute won, every review counted, everything
      // approved and paid
      for (const s of sales.filter((x) => x.open)) {
        await l.dispute(s.id, `dp_${s.id}_${s.disputes}`, "won");
        s.open = false;
      }
      for (const s of sales.filter((x) => x.review && !x.refunded)) {
        const baseCents = s.baseCents - Math.floor(s.baseCents / 2);
        await l.count(s.id, baseCents);
        s.review = false;
        s.baseCents = baseCents;
        s.commissionCents = commissionCents(baseCents, RATE);
      }
      await approve();
      await pay();
      await checkBalance();
      expect(payments).toBeGreaterThan(0);
    },
  );
});
