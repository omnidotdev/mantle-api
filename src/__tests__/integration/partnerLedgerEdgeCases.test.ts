import { describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import { importEtsyOrders, resolveConversion } from "lib/partners/ledger";
import { payoutStatementLines } from "lib/partners/notify";
import {
  approveCommissions,
  partnerStatements,
  recordPayout,
  voidPayout,
} from "lib/partners/payouts";
import { setupTestContext } from "test/setup/testContext";

/**
 * Ledger edge cases against a real database: refunds settled without a
 * human, clawbacks netted against later earnings and written off when a
 * partner leaves, a paid sale counted again, imports kept within their
 * program, and removed or paused partners no longer earning
 */

const ORG = "org-ledger-edges";
const owner = { id: "user-edges-owner", name: "Owner" };

// Neither shipping nor tax, so a partial refund's reduced item total is known
const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Shipping,Sales Tax,Order Total,Adjusted Order Total";

type Row = {
  date: string;
  id: string;
  value: number;
  code?: string;
  adjusted?: number;
};

const csv = (rows: Row[]) =>
  [
    HEADER,
    ...rows.map((r) => {
      const total = r.value.toFixed(2);
      return `${r.date},${r.id},buyer-${r.id},${r.code ?? "JANE10"},USD,${total},0.00,0.00,0.00,${total},${r.adjusted ?? ""}`;
    }),
  ].join("\n");

describe("partner ledger edge cases", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedProgram = async () => {
    const programId = await one(
      "insert into partner_program (organization_id, name, minimum_payout) values ($1, 'Creators', 1) returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.10)",
      [ORG, programId],
    );
    return programId;
  };

  const seedPartner = async (programId: string, code: string) => {
    const personId = await one(
      "insert into person (organization_id, first_name, last_name) values ($1, 'Jane', 'Doe') returning id",
      [ORG],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status, agreement_signed_on) values ($1, $2, $3, '2026-10-01', 'received', '2026-10-01') returning id",
      [ORG, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, $3)",
      [ORG, partnerId, code],
    );
    return partnerId;
  };

  const seed = async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await seedProgram();
    const partnerId = await seedPartner(programId, "JANE10");
    return { programId, partnerId };
  };

  const run = (programId: string, rows: Row[]) =>
    importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [csv(rows)],
      dryRun: false,
    });

  const approve = (programId: string, asOf = "2027-01-15") =>
    approveCommissions(ctx.db, { organizationId: ORG, programId, asOf });

  const pay = (partnerId: string, amount?: string) =>
    recordPayout(ctx.db, ORG, {
      partnerId,
      paidOn: "2027-01-16",
      amount,
      disclosureChecked: true,
      recordedBy: owner.id,
    });

  const statement = async (programId: string) =>
    (await partnerStatements(ctx.db, ORG, programId, "2027-02-20"))[0]!;

  const commissions = async () =>
    (
      await ctx.pool.query<{
        external_order_id: string;
        status: string;
        amount: string;
        reversal_reason: string | null;
      }>(
        `select v.external_order_id, c.status, c.amount, c.reversal_reason
           from commission c join conversion v on v.id = c.conversion_id
          order by v.external_order_id, c.created_at`,
      )
    ).rows;

  const conversion = async (externalOrderId: string) =>
    (
      await ctx.pool.query(
        "select id, state, review_reason, base_amount from conversion where external_order_id = $1",
        [externalOrderId],
      )
    ).rows[0];

  test("a full refund of a paid sale stops it counting with no review, and the next payout nets it", async () => {
    const { programId, partnerId } = await seed();
    await run(programId, [
      { date: "11/02/26", id: "a", value: 100 },
      { date: "11/03/26", id: "b", value: 50 },
    ]);
    await approve(programId);
    await pay(partnerId);

    const refund = await run(programId, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 0 },
    ]);
    expect(refund.result.review).toEqual([]);
    expect(refund.result.refundedConversions).toBe(1);
    expect(await conversion("a")).toMatchObject({
      state: "excluded",
      review_reason: "refunded",
    });
    expect(await commissions()).toEqual([
      expect.objectContaining({ external_order_id: "a", status: "reversed", reversal_reason: "refund" }),
      expect.objectContaining({ external_order_id: "b", status: "paid" }),
    ]);

    // Owed goes negative and the clawback shows as its own line
    expect(await statement(programId)).toMatchObject({
      earned: "5.00",
      paid: "15.00",
      owed: "-10.00",
      clawedBack: "10.00",
      writtenOff: "0.00",
    });

    // Later earnings pay it back before anything is paid out
    await run(programId, [
      { date: "11/20/26", id: "c", value: 300 },
      { date: "11/21/26", id: "d", value: 100 },
    ]);
    await approve(programId);
    expect((await statement(programId)).owed).toBe("30.00");
    await pay(partnerId);
    expect((await statement(programId)).owed).toBe("0.00");
  });

  test("a partial refund counts on the reduced item total, an approved commission lowered with just the difference reversed", async () => {
    const { programId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
    await approve(programId);

    const partial = await run(programId, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 60 },
    ]);
    expect(partial.result.review).toEqual([]);
    expect(partial.result.reducedConversions).toBe(1);
    expect(await conversion("a")).toMatchObject({
      state: "counted",
      base_amount: "60.00",
    });
    expect(await commissions()).toEqual([
      expect.objectContaining({ status: "approved", amount: "6.00", reversal_reason: null }),
      expect.objectContaining({ status: "reversed", amount: "4.00", reversal_reason: "refund" }),
    ]);
    expect(partial.events.map((e) => [e.type, e.data.amount])).toEqual([
      ["mantle.commission.reversed", "4.00"],
    ]);

    // Importing it again changes nothing
    const again = await run(programId, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 60 },
    ]);
    expect(again.result.unchangedConversions).toBe(1);
    expect(again.events).toEqual([]);
  });

  test("a sale a human excluded stays excluded when a later export prices a partial refund", async () => {
    const { programId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);

    const { id } = (await conversion("a")) as { id: string };
    await resolveConversion(ctx.db, ORG, {
      conversionId: id,
      decision: "EXCLUDE",
      note: "Fraud",
      decidedBy: owner.id,
    });

    const reimport = await run(programId, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 60 },
    ]);
    expect(reimport.result.reducedConversions).toBe(0);
    expect(reimport.result.review).toEqual([]);
    expect(reimport.events).toEqual([]);
    expect(await conversion("a")).toMatchObject({ state: "excluded" });
    expect(
      (
        await ctx.pool.query(
          "select decided_by, note, facts->>'adjustedTotal' as adjusted from conversion where id = $1",
          [id],
        )
      ).rows[0],
    ).toEqual({ decided_by: owner.id, note: "Fraud", adjusted: "60" });
    expect(await commissions()).toEqual([
      expect.objectContaining({ status: "reversed", amount: "10.00" }),
    ]);
  });

  test("a paid sale an import sends to review is taken off the next payment once, and paid again when counted", async () => {
    const { programId, partnerId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
    await approve(programId);
    await pay(partnerId);

    // A higher total on a paid order waits for the owner
    const reimport = await run(programId, [
      { date: "11/02/26", id: "a", value: 120 },
    ]);
    expect(reimport.result.review.map((r) => r.reason)).toEqual(["adjusted"]);
    expect(await commissions()).toEqual([
      expect.objectContaining({ status: "reversed", amount: "10.00", reversal_reason: "adjusted" }),
    ]);
    expect(await statement(programId)).toMatchObject({ earned: "0.00", owed: "-10.00" });

    // Importing it again changes nothing
    expect(
      (await run(programId, [{ date: "11/02/26", id: "a", value: 120 }])).events,
    ).toEqual([]);

    const { id } = (await conversion("a")) as { id: string };
    await resolveConversion(ctx.db, ORG, {
      conversionId: id,
      decision: "COUNT",
      decidedBy: owner.id,
    });
    expect(await statement(programId)).toMatchObject({ earned: "12.00", owed: "2.00" });

    // The next payment covers it again and takes the earlier payment off, once
    const { payoutId } = await pay(partnerId, "2.00");
    const lines = await payoutStatementLines(ctx.db, payoutId);
    expect(lines.orders.map((o) => [o.orderNumber, o.commissionCents])).toEqual([
      ["a", 1200],
    ]);
    expect(
      lines.clawbacks.map((c) => [c.orderNumber, c.commissionCents, c.reason]),
    ).toEqual([["a", 1000, "other"]]);
    expect(await statement(programId)).toMatchObject({ owed: "0.00" });
  });

  test("a partial refund of a paid sale takes just the difference out of the next payout", async () => {
    const { programId, partnerId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
    await approve(programId);
    await pay(partnerId);

    await run(programId, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 60 },
    ]);
    expect(await commissions()).toEqual([
      expect.objectContaining({ status: "paid", amount: "6.00" }),
      expect.objectContaining({ status: "reversed", amount: "4.00", reversal_reason: "refund" }),
    ]);
    expect(await statement(programId)).toMatchObject({
      earned: "6.00",
      paid: "10.00",
      owed: "-4.00",
      clawedBack: "4.00",
    });

    // The next sale pays it back first
    await run(programId, [{ date: "11/20/26", id: "b", value: 100 }]);
    await approve(programId);
    expect((await statement(programId)).owed).toBe("6.00");
    await pay(partnerId);
    expect((await statement(programId)).owed).toBe("0.00");
    expect(
      (await commissions()).filter((c) => c.status === "paid").map((c) => c.amount),
    ).toEqual(["6.00", "10.00"]);
  });

  test("a paid sale excluded and then counted again earns again, approved at the rate it was paid at", async () => {
    const { programId, partnerId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
    await approve(programId);
    await pay(partnerId, "10.00");

    const { id } = (await conversion("a")) as { id: string };
    await resolveConversion(ctx.db, ORG, {
      conversionId: id,
      decision: "EXCLUDE",
      decidedBy: owner.id,
    });
    const counted = await resolveConversion(ctx.db, ORG, {
      conversionId: id,
      decision: "COUNT",
      decidedBy: owner.id,
    });

    expect(counted.map((e) => e.type)).toEqual(["mantle.commission.approved"]);
    expect(await commissions()).toEqual([
      expect.objectContaining({ status: "reversed", amount: "10.00" }),
      expect.objectContaining({ status: "approved", amount: "10.00" }),
    ]);
  });

  test("voiding a payout un-pays the commissions it paid that were reversed since", async () => {
    const { programId, partnerId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
    await approve(programId);
    const { payoutId } = await pay(partnerId);
    await run(programId, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 0 },
    ]);
    expect((await statement(programId)).clawedBack).toBe("10.00");

    await voidPayout(ctx.db, ORG, { payoutId });

    const { rows } = await ctx.pool.query(
      "select status, payout_id, paid_at from commission",
    );
    expect(rows).toEqual([{ status: "reversed", payout_id: null, paid_at: null }]);
    expect(await statement(programId)).toMatchObject({
      owed: "0.00",
      clawedBack: "0.00",
    });
  });

  test("an import never touches an order another program already holds", async () => {
    const { programId } = await seed();
    const otherProgram = await seedProgram();
    await seedPartner(otherProgram, "OTHER10");
    await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);

    const before = await conversion("a");
    const other = await run(otherProgram, [
      { date: "11/02/26", id: "a", value: 100, adjusted: 0 },
    ]);

    expect(other.result.otherProgramOrders).toBe(1);
    expect(other.result.updatedConversions).toBe(0);
    expect(await conversion("a")).toEqual(before);
  });

  describe("removed and paused partners", () => {
    const updatePartner = (rowId: string, patch: Record<string, unknown>) =>
      asOwner().execute(
        /* GraphQL */ `
          mutation ($input: UpdatePartnerInput!) {
            updatePartner(input: $input) { clientMutationId }
          }
        `,
        { input: { rowId, patch } },
      );

    const dates = async (partnerId: string) =>
      (
        await ctx.pool.query(
          "select status, ended_on::text, paused_on::text from partner where id = $1",
          [partnerId],
        )
      ).rows[0];

    const today = () => new Date().toISOString().slice(0, 10);

    test("removing a partner through the API ends them today, so later sales do not count", async () => {
      const { programId, partnerId } = await seed();

      const removed = await updatePartner(partnerId, { status: "removed" });
      expect(removed.errors).toBeUndefined();
      expect(await dates(partnerId)).toEqual({
        status: "removed",
        ended_on: today(),
        paused_on: null,
      });

      const tomorrow = new Date(Date.now() + 86_400_000);
      const date = `${tomorrow.getUTCMonth() + 1}/${tomorrow.getUTCDate()}/${tomorrow.getUTCFullYear()}`;
      const result = await run(programId, [{ date, id: "late", value: 100 }]);
      expect(result.result.newConversions).toBe(0);
      expect(result.result.usedAfterEnd).toEqual([
        expect.objectContaining({ code: "JANE10", orders: 1 }),
      ]);
    });

    test("an end date the owner set is kept on removal", async () => {
      const { partnerId } = await seed();
      await updatePartner(partnerId, { status: "removed", endedOn: "2026-12-01" });
      expect((await dates(partnerId))?.ended_on).toBe("2026-12-01");
    });

    test("sales during a pause wait for review, and resuming clears the pause", async () => {
      const { programId, partnerId } = await seed();
      await ctx.pool.query(
        "update partner set status = 'paused', paused_on = '2026-11-10', pause_reason = 'Checking a post' where id = $1",
        [partnerId],
      );

      const result = await run(programId, [
        { date: "11/02/26", id: "a", value: 100 },
        { date: "11/12/26", id: "b", value: 100 },
      ]);
      expect(result.result.review.map((r) => [r.externalOrderId, r.reason])).toEqual([
        ["b", "partner_paused"],
      ]);

      await updatePartner(partnerId, { status: "approved" });
      expect((await dates(partnerId))?.paused_on).toBeNull();
      const resumed = await ctx.pool.query(
        "select pause_reason from partner where id = $1",
        [partnerId],
      );
      expect(resumed.rows[0]?.pause_reason).toBeNull();

      // A pause needs a reason the owner can give the partner
      const silent = await updatePartner(partnerId, { status: "paused" });
      expect(
        (silent.errors?.[0] as { extensions?: { code?: string } } | undefined)
          ?.extensions?.code,
      ).toBe("PAUSE_REASON_REQUIRED");
      expect((await dates(partnerId))?.status).toBe("approved");

      const paused = await updatePartner(partnerId, {
        status: "paused",
        pauseReason: "A post did not disclose the partnership",
      });
      expect(paused.errors).toBeUndefined();
      expect((await dates(partnerId))?.paused_on).toBe(today());
    });

    test("a removed partner's negative balance is written off, never asked back", async () => {
      const { programId, partnerId } = await seed();
      await run(programId, [{ date: "11/02/26", id: "a", value: 100 }]);
      await approve(programId);
      await pay(partnerId);
      await run(programId, [
        { date: "11/02/26", id: "a", value: 100, adjusted: 0 },
      ]);
      expect((await statement(programId)).owed).toBe("-10.00");

      await updatePartner(partnerId, { status: "removed" });
      expect(await statement(programId)).toMatchObject({
        owed: "0.00",
        clawedBack: "10.00",
        writtenOff: "10.00",
        payNow: false,
      });
    });
  });
});
