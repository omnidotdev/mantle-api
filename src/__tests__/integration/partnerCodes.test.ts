import { describe, expect, test } from "bun:test";

import { setModule } from "lib/modules";
import { importEtsyOrders } from "lib/partners/ledger";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";

/**
 * Referral code lifecycle: a code orders used stays with its partner, Etsy
 * coupons whose code stopped earning are listed until confirmed off, and
 * orders that used a code after it stopped earning are listed per code
 */

const ORG = "org-partner-codes";
const OTHER_ORG = "org-partner-codes-other";
const owner = { id: "user-codes-owner", name: "Owner" };
const member = { id: "user-codes-member", name: "Member" };

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

const csv = (rows: { date: string; id: string; code?: string }[]) =>
  [
    HEADER,
    ...rows.map(
      (r) =>
        `${r.date},${r.id},buyer-${r.id},${r.code ?? "JANE10"},USD,100.00,0.00,100.00,`,
    ),
  ].join("\n");

const errorCode = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

const ALERTS = /* GraphQL */ `
  query ($organizationId: String!) {
    partnerCodeAlerts(organizationId: $organizationId) {
      couponsToCreate { code channel }
      couponsToTurnOff { code partnerName reason }
      codesUsedAfterEnd { code partnerName orders latestOn }
    }
  }
`;

type Alerts = {
  partnerCodeAlerts: {
    couponsToCreate: { code: string; channel: string }[];
    couponsToTurnOff: { code: string; partnerName: string; reason: string }[];
    codesUsedAfterEnd: {
      code: string;
      partnerName: string;
      orders: number;
      latestOn: string;
    }[];
  };
};

describe("partner codes", () => {
  const ctx = setupTestContext();
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedPartner = async (programId: string, firstName: string) => {
    const personId = await one(
      "insert into person (organization_id, first_name) values ($1, $2) returning id",
      [ORG, firstName],
    );
    return one(
      "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-10-01') returning id",
      [ORG, programId, personId],
    );
  };

  const seed = async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.10)",
      [ORG, programId],
    );
    const jane = await seedPartner(programId, "Jane");
    const ann = await seedPartner(programId, "Ann");
    const codeId = await one(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10') returning id",
      [ORG, jane],
    );
    return { programId, jane, ann, codeId };
  };

  const createCode = (partnerId: string, code: string) =>
    asMember().execute<{
      createReferralCode: { referralCode: { rowId: string } };
    }>(
      /* GraphQL */ `
        mutation ($input: CreateReferralCodeInput!) {
          createReferralCode(input: $input) { referralCode { rowId } }
        }
      `,
      { input: { referralCode: { organizationId: ORG, partnerId, code } } },
    );

  const deleteCode = (rowId: string) =>
    asMember().execute(
      /* GraphQL */ `
        mutation ($input: DeleteReferralCodeInput!) {
          deleteReferralCode(input: $input) { clientMutationId }
        }
      `,
      { input: { rowId } },
    );

  const updateCode = (rowId: string, patch: Record<string, unknown>) =>
    asMember().execute(
      /* GraphQL */ `
        mutation ($input: UpdateReferralCodeInput!) {
          updateReferralCode(input: $input) { clientMutationId }
        }
      `,
      { input: { rowId, patch } },
    );

  const alerts = async () => {
    const result = await asMember().execute<Alerts>(ALERTS, {
      organizationId: ORG,
    });
    expect(result.errors).toBeUndefined();
    return result.data!.partnerCodeAlerts;
  };

  const run = (programId: string, rows: Parameters<typeof csv>[0]) =>
    importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [csv(rows)],
      dryRun: false,
    });

  test("a code another partner holds is refused with the reason", async () => {
    const { ann } = await seed();

    const taken = await createCode(ann, "JANE10");
    expect(errorCode(taken)).toBe("CODE_TAKEN");
    expect(taken.errors?.[0]?.message).toBe(
      "JANE10 is already another partner's code. Choose another code",
    );
  });

  const updateProgram = (rowId: string, patch: Record<string, unknown>) =>
    ctx.graphqlAs(owner, [ORG]).execute(
      /* GraphQL */ `
        mutation ($input: UpdatePartnerProgramInput!) {
          updatePartnerProgram(input: $input) { clientMutationId }
        }
      `,
      { input: { rowId, patch } },
    );

  test("a program with a link site refuses a code its referral link cannot carry", async () => {
    const { programId, ann } = await seed();
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev' where id = $1",
      [programId],
    );

    const short = await createCode(ann, "A");
    expect(errorCode(short)).toBe("INVALID_CODE");
    expect(short.errors?.[0]?.message).toBe(
      "A is too short to work in a referral link. Codes in this program need at least 2 letters or digits",
    );
    expect((await createCode(ann, "AN")).errors).toBeUndefined();
  });

  test("an Etsy program, or one with no link site, still takes a 1-character code", async () => {
    const { programId, ann } = await seed();
    expect((await createCode(ann, "A")).errors).toBeUndefined();

    // The Etsy coupon link carries any code, so a link site beside a shop changes nothing
    await ctx.pool.query("update referral_code set active = false where code = 'A'");
    await ctx.pool.query(
      "update partner_program set etsy_shop = 'matterforgeco', link_site = 'https://omni.dev' where id = $1",
      [programId],
    );
    expect((await createCode(ann, "B")).errors).toBeUndefined();
  });

  test("a Halo program takes a 1-character code beside a link site, and refuses losing its store while the code is active", async () => {
    const { programId, ann } = await seed();
    const store = "7b1e3c1a-4d6f-4a8e-9b2c-1f0a2b3c4d5e";
    await ctx.pool.query(
      "update partner_program set halo_store_id = $2, link_site = 'https://omni.dev' where id = $1",
      [programId, store],
    );
    expect((await createCode(ann, "A")).errors).toBeUndefined();

    // Without the store its partners share the referral link, which cannot carry it
    const refused = await updateProgram(programId, { haloStoreId: null });
    expect(errorCode(refused)).toBe("INVALID_CODE");
    expect(refused.errors?.[0]?.message).toContain("A is too short");
  });

  test("a link site is refused while a partner's active code is too short for it", async () => {
    const { programId, ann } = await seed();
    expect((await createCode(ann, "A")).errors).toBeUndefined();

    const refused = await updateProgram(programId, {
      linkSite: "https://omni.dev",
    });
    expect(errorCode(refused)).toBe("INVALID_CODE");
    expect(refused.errors?.[0]?.message).toContain("A is too short");

    // Switched off, it no longer stands in the way
    await ctx.pool.query("update referral_code set active = false where code = 'A'");
    expect(
      (
        await updateProgram(programId, {
          linkSite: "https://omni.dev",
          recurringMonths: 12,
        })
      ).errors,
    ).toBeUndefined();
  });

  const MONTHS_REFUSAL =
    "A program whose partners share a link needs Recurring months: how many months a referred customer earns commission";

  const createProgram = (values: Record<string, unknown>) =>
    ctx.graphqlAs(owner, [ORG]).execute(
      /* GraphQL */ `
        mutation ($input: CreatePartnerProgramInput!) {
          createPartnerProgram(input: $input) { clientMutationId }
        }
      `,
      {
        input: {
          partnerProgram: { organizationId: ORG, name: "Referrals", ...values },
        },
      },
    );

  test("a link program is not created without recurring months", async () => {
    await setModule(ctx.db, ORG, "partners", true);

    const refused = await createProgram({ linkSite: "https://omni.dev" });
    expect(errorCode(refused)).toBe("RECURRING_MONTHS_REQUIRED");
    expect(refused.errors?.[0]?.message).toBe(MONTHS_REFUSAL);

    expect(
      (await createProgram({ linkSite: "https://omni.dev", recurringMonths: 12 }))
        .errors,
    ).toBeUndefined();
  });

  test("a code program is created without recurring months", async () => {
    await setModule(ctx.db, ORG, "partners", true);

    expect(
      (
        await createProgram({
          etsyShop: "matterforgeco",
          linkSite: "https://omni.dev",
        })
      ).errors,
    ).toBeUndefined();
  });

  test("a program does not become a link program without recurring months, nor clear them as one", async () => {
    const { programId } = await seed();

    const becoming = await updateProgram(programId, {
      linkSite: "https://omni.dev",
    });
    expect(errorCode(becoming)).toBe("RECURRING_MONTHS_REQUIRED");
    expect(becoming.errors?.[0]?.message).toBe(MONTHS_REFUSAL);

    expect(
      (
        await updateProgram(programId, {
          linkSite: "https://omni.dev",
          recurringMonths: 6,
        })
      ).errors,
    ).toBeUndefined();

    const clearing = await updateProgram(programId, { recurringMonths: null });
    expect(errorCode(clearing)).toBe("RECURRING_MONTHS_REQUIRED");

    // Losing its link site makes it a program without a referral link, which needs no months
    expect(
      (await updateProgram(programId, { linkSite: null, recurringMonths: null }))
        .errors,
    ).toBeUndefined();
  });

  test("a link program saved without months before still takes an edit that leaves its link and months alone", async () => {
    const { programId } = await seed();
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev' where id = $1",
      [programId],
    );

    expect(
      (await updateProgram(programId, { name: "Referrers" })).errors,
    ).toBeUndefined();
    expect(
      errorCode(
        await updateProgram(programId, { linkSite: "https://www.omni.dev" }),
      ),
    ).toBe("RECURRING_MONTHS_REQUIRED");
  });

  test("a used code cannot be deleted or given away, even switched off; an unused one can be deleted", async () => {
    const { programId, ann, codeId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a" }]);
    await updateCode(codeId, { active: false });

    const remove = await deleteCode(codeId);
    expect(errorCode(remove)).toBe("CODE_IN_USE");
    expect(remove.errors?.[0]?.message).toBe(
      "JANE10 was used by 1 order, so it is kept to credit them. Switch it off instead",
    );

    const reuse = await createCode(ann, "JANE10");
    expect(errorCode(reuse)).toBe("CODE_TAKEN");
    expect(reuse.errors?.[0]?.message).toContain("stays with the partner who earned them");

    const unused = await createCode(ann, "ANN10");
    expect(unused.errors).toBeUndefined();
    const id = unused.data!.createReferralCode.referralCode.rowId;
    expect((await deleteCode(id)).errors).toBeUndefined();
  });

  test("a code whose row is gone stays reserved by the orders that used it", async () => {
    const { programId, jane, ann, codeId } = await seed();
    await run(programId, [{ date: "11/02/26", id: "a" }]);
    // Deleted before codes were kept for good
    await ctx.pool.query("delete from referral_code where id = $1", [codeId]);

    expect(errorCode(await createCode(ann, "JANE10"))).toBe("CODE_TAKEN");
    expect((await createCode(jane, "JANE10")).errors).toBeUndefined();
  });

  test("another workspace's caller learns nothing from the code checks", async () => {
    const { codeId } = await seed();
    const outsider = ctx.graphqlAs(owner, [OTHER_ORG]);
    const result = await outsider.execute(
      /* GraphQL */ `
        mutation ($input: DeleteReferralCodeInput!) {
          deleteReferralCode(input: $input) { clientMutationId }
        }
      `,
      { input: { rowId: codeId } },
    );
    expect(errorCode(result)).not.toBe("CODE_IN_USE");
    expect(
      (await ctx.pool.query("select 1 from referral_code where id = $1", [codeId]))
        .rowCount,
    ).toBe(1);
  });

  test("coupons are listed to turn off once their code stops earning, until confirmed off", async () => {
    const { jane, ann, codeId } = await seed();
    const annCode = (await createCode(ann, "ANN10")).data!.createReferralCode
      .referralCode.rowId;
    expect((await alerts()).couponsToTurnOff).toEqual([]);

    await updateCode(codeId, { active: false });
    await ctx.pool.query("update partner set status = 'paused', pause_reason = 'Checking a post' where id = $1", [ann]);
    expect((await alerts()).couponsToTurnOff).toEqual([
      { code: "ANN10", partnerName: "Ann", reason: "partner_paused" },
      { code: "JANE10", partnerName: "Jane", reason: "code_off" },
    ]);

    await updateCode(codeId, { etsyCouponOffAt: new Date().toISOString() });
    expect((await alerts()).couponsToTurnOff.map((c) => c.code)).toEqual([
      "ANN10",
    ]);

    // A partner whose end date has passed is listed too
    await ctx.pool.query(
      "update partner set status = 'approved', ended_on = '2026-11-01' where id = $1",
      [ann],
    );
    expect((await alerts()).couponsToTurnOff).toEqual([
      { code: "ANN10", partnerName: "Ann", reason: "partner_ended" },
    ]);
    expect(annCode).toBeDefined();
    expect(jane).toBeDefined();
  });

  test("only codes that live on Etsy or Halo are listed to create or turn off, each under its channel", async () => {
    const { programId, jane, ann, codeId } = await seed();
    const kim = await seedPartner(programId, "Kim");
    const kimCode = await one(
      "insert into referral_code (organization_id, partner_id, code, channel) values ($1, $2, 'KIM10', 'link') returning id",
      [ORG, kim],
    );
    const annCode = await one(
      "insert into referral_code (organization_id, partner_id, code, etsy_coupon_pending) values ($1, $2, 'ANN10', true) returning id",
      [ORG, ann],
    );
    await ctx.pool.query(
      "update referral_code set active = false where id = any($1::uuid[])",
      [[codeId, kimCode]],
    );
    const listed = async () => {
      const { couponsToCreate } = await alerts();
      const turnOff = await asMember().execute<{
        partnerCodeAlerts: { couponsToTurnOff: { code: string; channel: string }[] };
      }>(
        /* GraphQL */ `
          query ($organizationId: String!) {
            partnerCodeAlerts(organizationId: $organizationId) {
              couponsToTurnOff { code channel }
            }
          }
        `,
        { organizationId: ORG },
      );
      return {
        toCreate: couponsToCreate,
        toTurnOff: turnOff.data!.partnerCodeAlerts.couponsToTurnOff,
      };
    };

    // A program on no channel: codes stored as Etsy coupons are Etsy's; a
    // link code is never listed
    expect(await listed()).toEqual({
      toCreate: [{ code: "ANN10", channel: "etsy" }],
      toTurnOff: [{ code: "JANE10", channel: "etsy" }],
    });

    // A referral link program: codes stored as Etsy coupons before link codes
    // had their own channel live in Mantle alone too
    await ctx.pool.query(
      "update partner_program set link_site = 'https://omni.dev' where id = $1",
      [programId],
    );
    expect(await listed()).toEqual({ toCreate: [], toTurnOff: [] });

    // With an Etsy shop as well, they are Etsy coupons again
    await ctx.pool.query(
      "update partner_program set etsy_shop = 'matterforgeco' where id = $1",
      [programId],
    );
    expect(await listed()).toEqual({
      toCreate: [{ code: "ANN10", channel: "etsy" }],
      toTurnOff: [{ code: "JANE10", channel: "etsy" }],
    });

    // A Halo program's codes stored as Etsy coupons are Halo discount codes
    await ctx.pool.query(
      "update partner_program set etsy_shop = null, link_site = null, halo_store_id = gen_random_uuid() where id = $1",
      [programId],
    );
    expect(await listed()).toEqual({
      toCreate: [{ code: "ANN10", channel: "halo" }],
      toTurnOff: [{ code: "JANE10", channel: "halo" }],
    });
    expect([jane, annCode]).toHaveLength(2);
  });

  test("orders using a code after it stopped earning are listed per code, not credited", async () => {
    const { programId, jane, codeId } = await seed();
    await ctx.pool.query(
      "update partner set status = 'removed', ended_on = '2026-11-10' where id = $1",
      [jane],
    );

    const first = await run(programId, [
      { date: "11/05/26", id: "a" },
      { date: "11/12/26", id: "b" },
      { date: "11/14/26", id: "c" },
    ]);
    expect(first.result.newConversions).toBe(1);
    expect(first.result.usedAfterEnd).toEqual([
      {
        code: "JANE10",
        partnerId: jane,
        partnerName: "Jane",
        orders: 2,
        latestOn: "2026-11-14",
      },
    ]);

    // Importing the same orders again lists them once
    await run(programId, [{ date: "11/14/26", id: "c" }]);
    expect((await alerts()).codesUsedAfterEnd).toEqual([
      { code: "JANE10", partnerName: "Jane", orders: 2, latestOn: "2026-11-14" },
    ]);

    // Confirming the coupon off clears the list until it is used again
    await updateCode(codeId, { etsyCouponOffAt: "2026-11-20T12:00:00Z" });
    expect((await alerts()).codesUsedAfterEnd).toEqual([]);
    await run(programId, [{ date: "11/22/26", id: "d" }]);
    expect((await alerts()).codesUsedAfterEnd).toEqual([
      { code: "JANE10", partnerName: "Jane", orders: 3, latestOn: "2026-11-22" },
    ]);

    // Late uses are kept by the import only
    const write = await updateCode(codeId, { lateUses: {} });
    expect(write.errors).toBeDefined();
  });
});
