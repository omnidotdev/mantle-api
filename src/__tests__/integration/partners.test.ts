import { describe, expect, test } from "bun:test";

import { deleteOrganizationData } from "lib/idp/deleteOrganizationData";
import { setModule } from "lib/modules";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";

/**
 * Partners module: programs, partners and referral codes through the
 * generated CRUD, and commission rules through setCommissionRule, behind the
 * module switch, the workspace guards and the admin-only rule for
 * program-wide settings
 */

const ORG = "org-partners";
const OTHER_ORG = "org-partners-other";

const owner = { id: "user-partners-owner", name: "Owner" };
const member = { id: "user-partners-member", name: "Member" };

const code = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;

const create = (type: string, key: string) => /* GraphQL */ `
  mutation ($input: Create${type}Input!) {
    create${type}(input: $input) { ${key} { rowId } }
  }
`;

const update = (type: string) => /* GraphQL */ `
  mutation ($input: Update${type}Input!) {
    update${type}(input: $input) { clientMutationId }
  }
`;

const remove = (type: string) => /* GraphQL */ `
  mutation ($input: Delete${type}Input!) {
    delete${type}(input: $input) { clientMutationId }
  }
`;

const SET_RULE = /* GraphQL */ `
  mutation ($input: SetCommissionRuleInput!) {
    setCommissionRule(input: $input) { commissionRule { rowId } }
  }
`;

describe("partners", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG, OTHER_ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  const seedPerson = (org = ORG) =>
    one(
      "insert into person (organization_id, first_name) values ($1, 'Audrey') returning id",
      [org],
    );

  const seedProgram = (org = ORG) =>
    one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [org],
    );

  const seedPartner = async (org = ORG) => {
    const programId = await seedProgram(org);
    const personId = await seedPerson(org);
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id) values ($1, $2, $3) returning id",
      [org, programId, personId],
    );

    return { programId, personId, partnerId };
  };

  const createProgram = (client = asOwner(), org = ORG) =>
    client.execute<{ createPartnerProgram: { partnerProgram: { rowId: string } } }>(
      create("PartnerProgram", "partnerProgram"),
      {
        input: {
          partnerProgram: {
            organizationId: org,
            name: "Creators",
            etsyShop: "matterforgeco",
          },
        },
      },
    );

  const createPartner = (
    values: Record<string, unknown>,
    client = asMember(),
  ) =>
    client.execute<{ createPartner: { partner: { rowId: string } } }>(
      create("Partner", "partner"),
      { input: { partner: { organizationId: ORG, ...values } } },
    );

  const createCode = (
    partnerId: string,
    value: string,
    client = asMember(),
    org = ORG,
  ) =>
    client.execute<{ createReferralCode: { referralCode: { rowId: string } } }>(
      create("ReferralCode", "referralCode"),
      {
        input: {
          referralCode: { organizationId: org, partnerId, code: value },
        },
      },
    );

  test("Partners must be on: a program cannot be created while it is off", async () => {
    const result = await createProgram();
    expect(code(result)).toBe("MODULE_DISABLED");
    expect(result.errors?.[0]?.message).toBe(
      "Partners is turned off for this workspace. An owner or admin can turn it on in Settings",
    );
    expect(
      (await ctx.pool.query("select 1 from partner_program")).rowCount,
    ).toBe(0);
  });

  test("an owner creates a program and its default flat 15% rule", async () => {
    await setModule(ctx.db, ORG, "partners", true);

    const program = await createProgram();
    expect(program.errors).toBeUndefined();
    const programId =
      program.data?.createPartnerProgram.partnerProgram.rowId ?? "";

    const rule = await asOwner().execute(SET_RULE, {
      input: { organizationId: ORG, programId, rate: "0.15" },
    });
    expect(rule.errors).toBeUndefined();

    const today = new Date().toISOString().slice(0, 10);
    const { rows } = await ctx.pool.query(
      "select p.hold_days, p.minimum_payout, p.buyer_discount_percent, p.currency, r.rate, r.levels, r.partner_id, r.effective_on::text from partner_program p join commission_rule r on r.program_id = p.id",
    );
    expect(rows).toEqual([
      {
        hold_days: 30,
        minimum_payout: "25.00",
        buyer_discount_percent: 10,
        currency: "USD",
        rate: "0.1500",
        levels: null,
        partner_id: null,
        effective_on: today,
      },
    ]);

    // A second rule is a change, kept beside the first from its own day
    const second = await asOwner().execute(SET_RULE, {
      input: { organizationId: ORG, programId, rate: "0.2" },
    });
    expect(second.errors).toBeUndefined();
    const { rowCount } = await ctx.pool.query("select 1 from commission_rule");
    expect(rowCount).toBe(2);
  });

  test("a rule has exactly one of a rate or levels", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await seedProgram();

    const both = await asOwner().execute(SET_RULE, {
      input: {
        organizationId: ORG,
        programId,
        rate: "0.15",
        levels: [{ from: "0", rate: "0.1" }],
      },
    });
    expect(both.errors).toBeDefined();

    const levels = await asOwner().execute(SET_RULE, {
      input: {
        organizationId: ORG,
        programId,
        levels: [
          { from: "0", rate: "0.1" },
          { from: "500", rate: "0.15" },
        ],
      },
    });
    expect(levels.errors).toBeUndefined();
  });

  test("only owners and admins write programs and rules", async () => {
    await setModule(ctx.db, ORG, "partners", true);

    const program = await createProgram(asMember());
    expect(program.errors?.[0]?.message).toContain("owners and admins");

    const programId = await seedProgram();
    const rule = await asMember().execute(SET_RULE, {
      input: { organizationId: ORG, programId, rate: "0.15" },
    });
    expect(rule.errors?.[0]?.message).toContain("owners and admins");

    const edit = await asMember().execute(update("PartnerProgram"), {
      input: { rowId: programId, patch: { holdDays: 0 } },
    });
    expect(edit.errors?.[0]?.message).toContain("owners and admins");

    const admin = ctx.graphqlAs(member, [ORG], ["admin"]);
    expect((await createProgram(admin)).errors).toBeUndefined();
  });

  test("a member adds a partner for a contact, with an uppercase code", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await seedProgram();
    const personId = await seedPerson();

    const partner = await createPartner({
      programId,
      personId,
      startedOn: "2026-12-01",
      payoutMethod: "PayPal",
    });
    expect(partner.errors).toBeUndefined();
    const partnerId = partner.data?.createPartner.partner.rowId ?? "";

    const { rows } = await ctx.pool.query(
      "select status, tax_form_status, own_buyer_ids, level_sales from partner where id = $1",
      [partnerId],
    );
    expect(rows[0]).toEqual({
      status: "approved",
      tax_form_status: "missing",
      own_buyer_ids: [],
      level_sales: "0.00",
    });

    expect((await createCode(partnerId, "AUDREY")).errors).toBeUndefined();

    // The app uppercases before sending; the API never rewrites a code
    expect((await createCode(partnerId, "audrey2")).errors).toBeDefined();
    expect((await createCode(partnerId, "AUD REY")).errors).toBeDefined();
    expect(
      (await createCode(partnerId, "A".repeat(21))).errors,
    ).toBeDefined();
  });

  test("a partner needs a person or a company", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const programId = await seedProgram();

    expect((await createPartner({ programId })).errors).toBeDefined();
  });

  test("a code is unique within a workspace, not across workspaces", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await setModule(ctx.db, OTHER_ORG, "partners", true);
    const { partnerId } = await seedPartner();
    const other = await seedPartner(OTHER_ORG);

    expect((await createCode(partnerId, "AUDREY")).errors).toBeUndefined();
    expect((await createCode(partnerId, "AUDREY")).errors).toBeDefined();
    expect(
      (await createCode(other.partnerId, "AUDREY", asOwner(), OTHER_ORG))
        .errors,
    ).toBeUndefined();
  });

  test("a partner cannot link to another workspace's contact or program", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await setModule(ctx.db, OTHER_ORG, "partners", true);
    const programId = await seedProgram();
    const other = await seedPartner(OTHER_ORG);

    const theirPerson = await createPartner(
      { programId, personId: other.personId },
      asOwner(),
    );
    expect(theirPerson.errors).toBeDefined();

    const theirProgram = await createPartner(
      { programId: other.programId, personId: await seedPerson() },
      asOwner(),
    );
    expect(theirProgram.errors).toBeDefined();

    // Nor can a code or rule hang off another workspace's partner
    const theirCode = await createCode(other.partnerId, "THEIRS", asOwner());
    expect(theirCode.errors).toBeDefined();

    expect((await ctx.pool.query("select 1 from partner")).rowCount).toBe(1);
  });

  test("a partner's program and a code's partner and value are set once", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const { partnerId } = await seedPartner();
    const otherProgram = await seedProgram();

    const move = await asOwner().execute(update("Partner"), {
      input: { rowId: partnerId, patch: { programId: otherProgram } },
    });
    expect(move.errors).toBeDefined();

    const codeId = (await createCode(partnerId, "AUDREY")).data
      ?.createReferralCode.referralCode.rowId;
    const rename = await asOwner().execute(update("ReferralCode"), {
      input: { rowId: codeId, patch: { code: "OTHER" } },
    });
    expect(rename.errors).toBeDefined();

    // A code can still be switched off
    const off = await asMember().execute(update("ReferralCode"), {
      input: { rowId: codeId, patch: { active: false } },
    });
    expect(off.errors).toBeUndefined();
  });

  test("a partner's level sales are kept by the server only", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const { partnerId, programId } = await seedPartner();

    const created = await createPartner({
      programId,
      personId: await seedPerson(),
      levelSales: "2000",
    });
    expect(created.errors).toBeDefined();

    const patched = await asOwner().execute(update("Partner"), {
      input: { rowId: partnerId, patch: { levelSales: "2000" } },
    });
    expect(patched.errors).toBeDefined();

    // Readable, for the partner's statement
    const read = await asMember().execute<{
      partner: { levelSales: string };
    }>(`query ($rowId: UUID!) { partner(rowId: $rowId) { levelSales } }`, {
      rowId: partnerId,
    });
    expect(read.data?.partner.levelSales).toBe("0.00");
  });

  test("deleting a contact who is a partner fails and keeps both", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const { personId } = await seedPartner();

    const result = await asOwner().execute(remove("Person"), {
      input: { rowId: personId },
    });
    expect(result.errors).toBeDefined();
    expect(
      (await ctx.pool.query("select 1 from person where id = $1", [personId]))
        .rowCount,
    ).toBe(1);
    expect((await ctx.pool.query("select 1 from partner")).rowCount).toBe(1);
  });

  test("with Partners off, every partner table refuses create, update and delete", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const { programId, partnerId } = await seedPartner();
    const codeId = await one(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUDREY') returning id",
      [ORG, partnerId],
    );
    const ruleId = await one(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.15) returning id",
      [ORG, programId],
    );
    await setModule(ctx.db, ORG, "partners", false);

    const tables = [
      {
        type: "PartnerProgram",
        key: "partnerProgram",
        id: programId,
        values: { name: "Second" },
        patch: { name: "Renamed" },
      },
      {
        type: "Partner",
        key: "partner",
        id: partnerId,
        values: { programId, personId: await seedPerson() },
        patch: { notes: "x" },
      },
      {
        type: "ReferralCode",
        key: "referralCode",
        id: codeId,
        values: { partnerId, code: "SECOND" },
        patch: { active: false },
      },
    ];

    for (const t of tables) {
      const created = await asOwner().execute(create(t.type, t.key), {
        input: { [t.key]: { organizationId: ORG, ...t.values } },
      });
      expect(code(created)).toBe("MODULE_DISABLED");

      const updated = await asOwner().execute(update(t.type), {
        input: { rowId: t.id, patch: t.patch },
      });
      expect(code(updated)).toBe("MODULE_DISABLED");

      const deleted = await asOwner().execute(remove(t.type), {
        input: { rowId: t.id },
      });
      expect(code(deleted)).toBe("MODULE_DISABLED");
    }

    // Rules change only through setCommissionRule, refused too
    const rule = await asOwner().execute(SET_RULE, {
      input: { organizationId: ORG, programId, partnerId, rate: "0.3" },
    });
    expect(code(rule)).toBe("MODULE_DISABLED");
    expect(ruleId).toBeDefined();

    const counts = await ctx.pool.query<{ n: number }>(
      `select (select count(*) from partner_program)
            + (select count(*) from commission_rule)
            + (select count(*) from partner)
            + (select count(*) from referral_code) as n`,
    );
    expect(Number(counts.rows[0]?.n)).toBe(4);

    // Reads stay open
    const list = await asMember().execute<{
      partners: { nodes: unknown[] };
    }>("{ partners { nodes { rowId } } }");
    expect(list.data?.partners.nodes).toHaveLength(1);
  });

  test("deleting a workspace's data removes every partner row", async () => {
    const { programId, partnerId } = await seedPartner();
    const codeId = await one(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'AUDREY') returning id",
      [ORG, partnerId],
    );
    const conversionId = await one(
      "insert into conversion (organization_id, program_id, partner_id, referral_code_id, code, external_order_id, occurred_on, base_amount, currency, state) values ($1, $2, $3, $4, 'AUDREY', '1001', '2026-11-01', 27, 'USD', 'counted') returning id",
      [ORG, programId, partnerId, codeId],
    );
    const payoutId = await one(
      "insert into payout (organization_id, partner_id, amount, currency, paid_on) values ($1, $2, 4.05, 'USD', '2027-01-02') returning id",
      [ORG, partnerId],
    );
    await ctx.pool.query(
      "insert into commission (organization_id, conversion_id, partner_id, amount, rate, currency, hold_until, status, paid_at, payout_id) values ($1, $2, $3, 4.05, 0.15, 'USD', '2026-12-01', 'paid', now(), $4)",
      [ORG, conversionId, partnerId, payoutId],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.15)",
      [ORG, programId],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, partner_id, rate) values ($1, $2, $3, 0.2)",
      [ORG, programId, partnerId],
    );
    await ctx.pool.query(
      "insert into referral (organization_id, user_id, partner_id, referral_code_id, code, referred_at) values ($1, 'user-referred', $2, $3, 'audrey', now())",
      [ORG, partnerId, codeId],
    );
    await seedPartner(OTHER_ORG);

    const counts = await deleteOrganizationData(ORG, ctx.db);
    expect(counts).toMatchObject({
      commissions: 1,
      conversions: 1,
      payouts: 1,
      referralCodes: 1,
      referrals: 1,
      commissionRules: 2,
      partners: 1,
      partnerPrograms: 1,
    });

    for (const table of [
      "commission",
      "conversion",
      "payout",
      "partner_program",
      "commission_rule",
      "partner",
      "referral_code",
      "referral",
      "person",
    ]) {
      const { rowCount } = await ctx.pool.query(
        `select 1 from ${table} where organization_id = $1`,
        [ORG],
      );
      expect(rowCount).toBe(0);
    }
    expect(
      (
        await ctx.pool.query(
          "select 1 from partner where organization_id = $1",
          [OTHER_ORG],
        )
      ).rowCount,
    ).toBe(1);
  });
});
