import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpResponse, http } from "msw";

import { setModule } from "lib/modules";
import { followDefaultRates } from "lib/partners/termsVersion";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";

/**
 * The canonical partner agreement, filled from the workspace's settings, the
 * program and the partner, and the version every partner's copy is tied to.
 * Signet is a mock here; every address is a placeholder
 */

const SIGNET = "https://api.signet.test";
const ORG = "org-partner-agreement-template";
const owner = {
  id: "gatekeeper-user-owner",
  email: "owner@northwind.test",
  name: "Olive Owner",
};

const TEMPLATE = readFileSync(
  join(import.meta.dir, "../fixtures/partnerAgreementTemplate.md"),
  "utf8",
);

const SEND = /* GraphQL */ `
  mutation ($input: SendPartnerOnboardingInput!) {
    sendPartnerOnboarding(input: $input) {
      partner {
        onboardingDocumentId
        agreementVersion
        agreementTermsVersion
      }
    }
  }
`;

const DRAFT = /* GraphQL */ `
  query ($id: UUID!) {
    partner(rowId: $id) {
      agreementDraft {
        text
        blanks
      }
    }
  }
`;

const UPDATE_PROGRAM = /* GraphQL */ `
  mutation ($input: UpdatePartnerProgramInput!) {
    updatePartnerProgram(input: $input) {
      partnerProgram {
        termsVersion
        termsVersionDate
      }
    }
  }
`;

const UPDATE_SETTINGS = /* GraphQL */ `
  mutation ($input: UpdateOrganizationSettingInput!) {
    updateOrganizationSetting(input: $input) {
      organizationSetting {
        rowId
      }
    }
  }
`;

const SET_RULE = /* GraphQL */ `
  mutation ($input: SetCommissionRuleInput!) {
    setCommissionRule(input: $input) {
      commissionRule {
        rowId
      }
    }
  }
`;

/** Today in UTC, the day of a workspace without a time zone */
const today = () => new Date().toISOString().slice(0, 10);

/** A Signet that accepts every send, keeping each cover text */
const mockSignet = () => {
  const covers: string[] = [];
  mswServer.use(
    http.post(`${SIGNET}/api/templates/:id/send`, async ({ request }) => {
      const body = (await request.json()) as {
        cover: { title: string; text: string };
      };
      // Signet prints the title over the text, so the partner sees both
      covers.push(`# ${body.cover.title}\n\n${body.cover.text}`);
      return HttpResponse.json(
        {
          ok: true,
          documentId: "doc-0001",
          status: "sent",
          documentUrl: "https://signet.test/documents/doc-0001",
        },
        { status: 201 },
      );
    }),
  );
  return covers;
};

const errorOf = (result: ExecutionResult<unknown>) => {
  const error = result.errors?.[0] as
    | { message: string; extensions?: { code?: string } }
    | undefined;
  return { code: error?.extensions?.code, message: error?.message ?? "" };
};

describe("the partner agreement template", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  let programId: string;
  let partnerId: string;

  /** A workspace with every legal fact set, the template as terms, and Jane */
  beforeEach(async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await ctx.pool.query(
      `update organization_settings
          set company_name = 'Northwind Goods LLC', state_of_formation = 'Minnesota',
              entity_type = 'limited liability company',
              privacy_url = 'northwind.example/privacy', signer_title = 'Owner'
        where organization_id = $1`,
      [ORG],
    );
    programId = await one(
      `insert into partner_program (organization_id, name, terms, buyer_discount_percent,
         etsy_shop, hold_days, minimum_payout, terms_version, terms_version_date)
       values ($1, 'Northwind partners', $2, 10, 'northwindco', 30, 25, 1, '2026-12-17')
       returning id`,
      [ORG, TEMPLATE],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate, effective_on) values ($1, $2, 0.1, '2026-01-01')",
      [ORG, programId],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, middle_name, last_name, emails) values ($1, 'Jane', 'Quinn', 'Doe', $2) returning id",
      [ORG, ["jane@example.com"]],
    );
    partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, payout_method) values ($1, $2, $3, '2026-12-17', 'Zelle') returning id",
      [ORG, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE')",
      [ORG, partnerId],
    );
  });

  const draft = async () =>
    (
      await asOwner().execute<{
        partner: { agreementDraft: { text: string; blanks: string[] } | null };
      }>(DRAFT, { id: partnerId })
    ).data?.partner.agreementDraft;

  test("every blank is filled, and Signet gets exactly the draft the page shows", async () => {
    const covers = mockSignet();

    const shown = await draft();
    expect(shown?.blanks).toEqual([]);
    expect(shown?.text).toContain(
      'This agreement is between **Northwind Goods LLC**, a Minnesota limited liability company ("Northwind Goods", "we" or "us"), and **Jane Quinn Doe** ("you"). It starts on December 17, 2026.',
    );
    expect(shown?.text).toContain(
      "Your code is `JANE`. It gives your audience 10% off at the Northwind Goods Etsy shop",
    );
    expect(shown?.text).toContain("`https://northwindco.etsy.com?coupon=JANE`");
    expect(shown?.text).toContain("You earn 10% of the item total");
    expect(shown?.text).toContain("We pay once a month in US dollars by Zelle when your balance reaches $25.");
    expect(shown?.text).not.toContain("Version");
    expect(shown?.text).toContain(
      "Olive Owner\\\nOwner\\\nNorthwind Goods LLC",
    );

    const result = await asOwner().execute<{
      sendPartnerOnboarding: {
        partner: {
          agreementVersion: string | null;
          agreementTermsVersion: number;
        };
      };
    }>(SEND, { input: { partnerId } });
    expect(result.errors).toBeUndefined();
    expect(result.data?.sendPartnerOnboarding.partner).toMatchObject({
      agreementVersion: null,
      agreementTermsVersion: 1,
    });

    // The draft without its signature blanks, which Signet replaces
    const withoutSignatures = shown!.text
      .split("\n\n")
      .filter(
        (paragraph) =>
          !/^(?:Signature:\s*)?_{3,}\s+Date:\s*_{3,}/.test(paragraph.trim()),
      )
      .join("\n\n")
      .trim();
    expect(covers).toEqual([`${withoutSignatures}\n`]);
  });

  test("an agreement with a blank nothing fills is never sent, and the blanks are named", async () => {
    const covers = mockSignet();
    await ctx.pool.query(
      "update organization_settings set state_of_formation = null, entity_type = ' ', privacy_url = null where organization_id = $1",
      [ORG],
    );

    expect((await draft())?.blanks).toEqual([
      "[STATE OF FORMATION]",
      "[ENTITY TYPE]",
      "[PRIVACY URL]",
    ]);

    const error = errorOf(await asOwner().execute(SEND, { input: { partnerId } }));
    expect(error.code).toBe("AGREEMENT_INCOMPLETE");
    expect(error.message).toContain(
      "[STATE OF FORMATION], [ENTITY TYPE], [PRIVACY URL]",
    );
    expect(covers).toHaveLength(0);
  });

  test("an agreement given in place of the program's is checked for blanks too", async () => {
    const covers = mockSignet();

    const error = errorOf(
      await asOwner().execute(SEND, {
        input: { partnerId, agreement: "Terms for [PARTNER NAME], see [SCHEDULE A]." },
      }),
    );
    expect(error.code).toBe("AGREEMENT_INCOMPLETE");
    expect(error.message).toContain("[SCHEDULE A]");
    expect(error.message).not.toContain("[PARTNER NAME]");
    expect(covers).toHaveLength(0);
  });

  test("before any partner has the current version, its terms are edited in place", async () => {
    const result = await asOwner().execute(UPDATE_PROGRAM, {
      input: { rowId: programId, patch: { terms: `${TEMPLATE}\nAn added line.` } },
    });
    expect(result.errors).toBeUndefined();
  });

  test("once a partner has the current version, a change to what it says needs a new version", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();

    const update = (patch: Record<string, unknown>) =>
      asOwner().execute<{
        updatePartnerProgram: {
          partnerProgram: { termsVersion: number; termsVersionDate: string };
        };
      }>(UPDATE_PROGRAM, { input: { rowId: programId, patch } });

    const refused = errorOf(await update({ terms: `${TEMPLATE}\nAn added line.` }));
    expect(refused.code).toBe("TERMS_VERSION_REQUIRED");
    expect(refused.message).toContain("Save it as version 2");

    // A program setting filled into the agreement counts as a change too
    expect(errorOf(await update({ holdDays: 45 })).code).toBe(
      "TERMS_VERSION_REQUIRED",
    );
    expect(errorOf(await update({ minimumPayout: "50.00" })).code).toBe(
      "TERMS_VERSION_REQUIRED",
    );

    // Saving the same values, or what the agreement does not state, is fine
    expect((await update({ holdDays: 30, minimumPayout: "25.00" })).errors)
      .toBeUndefined();
    expect((await update({ name: "Northwind creators" })).errors).toBeUndefined();

    const bumped = await update({
      terms: `${TEMPLATE}\nAn added line.`,
      termsVersion: 2,
      termsVersionDate: "2027-01-05",
    });
    expect(bumped.errors).toBeUndefined();
    expect(bumped.data?.updatePartnerProgram.partnerProgram).toEqual({
      termsVersion: 2,
      termsVersionDate: "2027-01-05",
    });

    // Partners already sent a version keep it, and the version never goes back
    expect(errorOf(await update({ termsVersion: 1 })).code).toBe(
      "TERMS_VERSION_REQUIRED",
    );
    // Nobody has version 2 yet, so it is still edited in place
    expect((await update({ terms: `${TEMPLATE}\nAnother line.` })).errors)
      .toBeUndefined();
  });

  test("naming a Halo store beside a link site changes the agreement's link, so it needs a new version", async () => {
    await ctx.pool.query(
      "update partner_program set etsy_shop = null, link_site = 'https://omni.dev', halo_store_url = 'https://aerialbiotechnics.com' where id = $1",
      [programId],
    );
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();

    const refused = errorOf(
      await asOwner().execute(UPDATE_PROGRAM, {
        input: {
          rowId: programId,
          patch: { haloStoreId: "7b1e3c1a-4d6f-4a8e-9b2c-1f0a2b3c4d5e" },
        },
      }),
    );
    expect(refused.code).toBe("TERMS_VERSION_REQUIRED");
  });

  /** The program's terms version and its date */
  const version = async () =>
    (
      await ctx.pool.query<{ terms_version: number; terms_version_date: string }>(
        "select terms_version, terms_version_date::text from partner_program where id = $1",
        [programId],
      )
    ).rows[0]!;

  const updateSettings = async (patch: Record<string, unknown>) => {
    const { rows } = await ctx.pool.query<{ id: string }>(
      "select id from organization_settings where organization_id = $1",
      [ORG],
    );
    return asOwner().execute(UPDATE_SETTINGS, {
      input: { rowId: rows[0]!.id, patch },
    });
  };

  /** Jane holds the program's current version again, as if sent it now */
  const holdCurrent = (id = partnerId) =>
    ctx.pool.query(
      "update partner set agreement_terms_version = (select terms_version from partner_program where id = $1), agreement_sent_at = now() where id = $2",
      [programId, id],
    );

  test("a workspace legal setting the agreement states raises the version once a partner holds it", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();

    const changes: Record<string, unknown>[] = [
      { companyName: "Northwind Supply LLC" },
      { stateOfFormation: "Wisconsin" },
      { entityType: "corporation" },
      { signerTitle: "Founder" },
      { privacyUrl: "northwind.example/legal/privacy" },
    ];
    let expected = 1;
    for (const patch of changes) {
      expect((await updateSettings(patch)).errors).toBeUndefined();
      expected += 1;
      expect(await version()).toEqual({
        terms_version: expected,
        terms_version_date: today(),
      });
      await holdCurrent();
    }

    // Jane's copy keeps the version it was sent under
    await ctx.pool.query(
      "update partner set agreement_terms_version = 1 where id = $1",
      [partnerId],
    );
    // Nobody holds the current version, so it is edited in place
    expect((await updateSettings({ stateOfFormation: "Iowa" })).errors)
      .toBeUndefined();
    expect((await version()).terms_version).toBe(expected);
  });

  test("a setting the agreement does not state, or the same value again, keeps the version", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();

    expect((await updateSettings({ contactName: "Olive" })).errors)
      .toBeUndefined();
    expect((await updateSettings({ stateOfFormation: "Minnesota" })).errors)
      .toBeUndefined();
    expect(await version()).toEqual({
      terms_version: 1,
      terms_version_date: "2026-12-17",
    });
  });

  test("before any partner has the agreement, a legal setting changes it in place", async () => {
    expect((await updateSettings({ companyName: "Northwind Supply LLC" })).errors)
      .toBeUndefined();
    expect((await version()).terms_version).toBe(1);
  });

  test("a program setting the agreement fills only through its text still needs a new version", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();

    const changed = errorOf(
      await asOwner().execute(UPDATE_PROGRAM, {
        input: { rowId: programId, patch: { currency: "EUR" } },
      }),
    );
    expect(changed.code).toBe("TERMS_VERSION_REQUIRED");
  });

  test("the program's default rate raises the version when it changes the agreement, a partner's own rate never does", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    const setRule = (input: Record<string, unknown>) =>
      asOwner().execute(SET_RULE, {
        input: { organizationId: ORG, programId, ...input },
      });

    // A one-off rate for Jane is agreed with her, not a program change
    expect((await setRule({ partnerId, rate: "0.15" })).errors).toBeUndefined();
    expect((await version()).terms_version).toBe(1);

    // A default change scheduled with notice leaves today's agreement alone
    expect((await setRule({ rate: "0.12" })).errors).toBeUndefined();
    expect((await version()).terms_version).toBe(1);

    // A default change from today rewrites it
    expect((await setRule({ rate: "0.12", effectiveOn: today() })).errors)
      .toBeUndefined();
    expect(await version()).toEqual({
      terms_version: 2,
      terms_version_date: today(),
    });
  });

  test("a scheduled default rate raises the version on its day, once, before the next partner is sent it", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    expect(
      (
        await asOwner().execute(SET_RULE, {
          input: { organizationId: ORG, programId, rate: "0.12" },
        })
      ).errors,
    ).toBeUndefined();
    expect((await version()).terms_version).toBe(1);

    const query = async (text: string, values: unknown[]) =>
      (await ctx.pool.query(text, values)).rows;
    expect(await followDefaultRates(query, ORG)).toEqual([]);

    // Its day comes
    await ctx.pool.query(
      "update commission_rule set effective_on = $2 where program_id = $1 and partner_id is null and rate = 0.12",
      [programId, today()],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Bob', 'Roe', $2) returning id",
      [ORG, ["bob@example.com"]],
    );
    const bobId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, payout_method) values ($1, $2, $3, $4, 'Zelle') returning id",
      [ORG, programId, personId, today()],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'BOB')",
      [ORG, bobId],
    );

    const sent = await asOwner().execute<{
      sendPartnerOnboarding: { partner: { agreementTermsVersion: number } };
    }>(SEND, { input: { partnerId: bobId } });
    expect(sent.errors).toBeUndefined();
    expect(sent.data?.sendPartnerOnboarding.partner.agreementTermsVersion).toBe(2);
    expect((await version()).terms_version).toBe(2);

    // Bob holds version 2 with the rate in force, so nothing more to raise
    expect(await followDefaultRates(query, ORG)).toEqual([]);
    expect((await version()).terms_version).toBe(2);
  });
});
