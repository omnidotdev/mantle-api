import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { setModule } from "lib/modules";
import { importEtsyOrders } from "lib/partners/ledger";
import { sendOwnerDigests, sendPayoutStatement } from "lib/partners/notify";
import { approveCommissions, recordPayout } from "lib/partners/payouts";
import { events } from "lib/providers";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";
import type { Mock } from "bun:test";
import type { HeraldEmail } from "lib/herald/client";

/**
 * The Partners module's emails through the workspace's Herald: a partner's
 * statement with each payment, only once they signed the partner agreement,
 * and the owner's monthly digest
 */

const HERALD = "https://api.herald.omni.dev";
const ORG = "org-partner-emails";
const owner = { id: "user-emails-owner", name: "Owner" };
const member = { id: "user-emails-member", name: "Member" };

const HEADER =
  "Sale Date,Order ID,Buyer User ID,Coupon Code,Currency,Order Value,Discount Amount,Order Total,Adjusted Order Total";

const code = (result: ExecutionResult<unknown>) =>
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

describe("partner emails", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);
  let emit: Mock<typeof events.emit>;

  beforeEach(() => {
    emit = spyOn(events, "emit").mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    emit.mockRestore();
  });

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  /**
   * Partners on, a Herald connection, the workspace's email, a 15% program,
   * and Jane (code JANE10) with an email, her tax form, and her agreement
   * signed unless told otherwise
   */
  const seed = async ({ signed = true, email = true } = {}) => {
    await setModule(ctx.db, ORG, "partners", true);
    await ctx.pool.query(
      "update organization_settings set email = 'hello@matterforge.test', company_name = 'MatterForge LLC' where organization_id = $1",
      [ORG],
    );
    await ctx.pool.query(
      `insert into channel_connection (organization_id, provider, status, credentials)
       values ($1, 'herald', 'active', $2)`,
      [ORG, JSON.stringify({ apiKey: "hk_partners" })],
    );
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    await ctx.pool.query(
      "insert into commission_rule (organization_id, program_id, rate) values ($1, $2, 0.15)",
      [ORG, programId],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Jane', 'Doe', $2) returning id",
      [ORG, email ? ["jane@example.com"] : null],
    );
    const partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status, agreement_signed_on) values ($1, $2, $3, '2026-10-01', 'received', $4) returning id",
      [ORG, programId, personId, signed ? "2026-10-01" : null],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10')",
      [ORG, partnerId],
    );
    return { programId, partnerId };
  };

  /** Two $100 orders, approved: $30 owed */
  const owe = async (programId: string) => {
    await importEtsyOrders(ctx.db, {
      organizationId: ORG,
      programId,
      files: [
        [
          HEADER,
          "11/02/26,1001,buyer-77,JANE10,USD,100.00,0.00,100.00,",
          "11/03/26,1002,buyer-78,JANE10,USD,100.00,0.00,100.00,",
        ].join("\n"),
      ],
      dryRun: false,
    });
    await approveCommissions(ctx.db, {
      organizationId: ORG,
      programId,
      asOf: "2026-12-05",
    });
  };

  const pay = (partnerId: string) =>
    recordPayout(ctx.db, ORG, {
      partnerId,
      paidOn: "2026-12-05",
      method: "PayPal",
      reference: "PP-1",
      disclosureChecked: true,
      recordedBy: null,
    });

  const waitFor = async (check: () => boolean) => {
    for (let i = 0; i < 50 && !check(); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
  };

  test("recording a payment emails the partner its statement, without buyer data", async () => {
    const sent = mockHerald();
    const { programId, partnerId } = await seed();
    await owe(programId);

    const result = await asOwner().execute(
      /* GraphQL */ `
        mutation ($input: RecordPartnerPayoutInput!) {
          recordPartnerPayout(input: $input) { payout { rowId } }
        }
      `,
      {
        input: {
          partnerId,
          paidOn: "2026-12-05",
          method: "PayPal",
          reference: "PP-1",
          disclosureChecked: true,
        },
      },
    );
    expect(result.errors).toBeUndefined();

    await waitFor(() => sent.length > 0);
    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email).toMatchObject({
      to: "jane@example.com",
      from: '"MatterForge" <hello@matterforge.test>',
      replyTo: "hello@matterforge.test",
      subject: "Your partner payment from MatterForge",
    });
    expect(email!.text).toContain("MatterForge sent you $30.00 on Dec 5, 2026");
    expect(email!.text).toContain("order 1001: $100.00 sale, 15% = $15.00");
    expect(email!.text).toContain("order 1002");
    expect(`${email!.text}${email!.html}`).not.toContain("buyer-");
  });

  test("nothing reaches a partner whose agreement is not signed", async () => {
    const sent = mockHerald();
    const { programId, partnerId } = await seed();
    await owe(programId);
    const { payoutId } = await pay(partnerId);

    // The agreement record was cleared after paying
    await ctx.pool.query(
      "update partner set agreement_signed_on = null where id = $1",
      [partnerId],
    );
    expect(await sendPayoutStatement(ctx.db, ORG, payoutId)).toBe("unsigned");
    expect(sent).toHaveLength(0);
  });

  test("no statement without the partner's email or a verified sender", async () => {
    const sent = mockHerald(["other.test"]);
    const { programId, partnerId } = await seed({ email: false });
    await owe(programId);
    const { payoutId } = await pay(partnerId);

    expect(await sendPayoutStatement(ctx.db, ORG, payoutId)).toBe("no_email");

    // With an email, the workspace's domain must still be verified in Herald
    await ctx.pool.query(
      "update person set emails = array['jane@example.com'] where organization_id = $1",
      [ORG],
    );
    expect(await sendPayoutStatement(ctx.db, ORG, payoutId)).toBe("no_sender");
    expect(sent).toHaveLength(0);

    // Not sent yet, so the payment has no sent time and the digest lists it
    const unsent = await ctx.pool.query(
      "select statement_sent_at from payout where id = $1",
      [payoutId],
    );
    expect(unsent.rows[0]?.statement_sent_at).toBeNull();

    mockHerald();
    expect(await sendPayoutStatement(ctx.db, ORG, payoutId)).toBe("sent");
    const sentAt = await ctx.pool.query(
      "select statement_sent_at from payout where id = $1",
      [payoutId],
    );
    expect(sentAt.rows[0]?.statement_sent_at).not.toBeNull();
  });

  test("an owner sends a statement again, and it records when it was sent", async () => {
    const { programId, partnerId } = await seed();
    await owe(programId);
    const { payoutId } = await pay(partnerId);
    const RESEND = /* GraphQL */ `
      mutation ($input: ResendPartnerStatementInput!) {
        resendPartnerStatement(input: $input) { payout { rowId statementSentAt } }
      }
    `;

    // Herald does not verify the sender: refused with the reason
    mockHerald(["other.test"]);
    const refused = await asOwner().execute(RESEND, { input: { payoutId } });
    expect(code(refused)).toBe("STATEMENT_NOT_SENT");

    const byMember = await asMember().execute(RESEND, { input: { payoutId } });
    expect(byMember.errors?.[0]?.message).toContain("owners and admins");

    const sent = mockHerald();
    const resent = await asOwner().execute<{
      resendPartnerStatement: { payout: { statementSentAt: string | null } };
    }>(RESEND, { input: { payoutId } });
    expect(resent.errors).toBeUndefined();
    expect(resent.data?.resendPartnerStatement.payout.statementSentAt).not.toBeNull();
    expect(sent).toHaveLength(1);
  });

  test("only owners and admins record when the agreement was signed", async () => {
    const { programId, partnerId } = await seed({ signed: false });
    const UPDATE = /* GraphQL */ `
      mutation ($input: UpdatePartnerInput!) {
        updatePartner(input: $input) { partner { agreementSignedOn } }
      }
    `;
    const CREATE = /* GraphQL */ `
      mutation ($input: CreatePartnerInput!) {
        createPartner(input: $input) { partner { rowId } }
      }
    `;
    const personId = await one(
      "insert into person (organization_id, first_name) values ($1, 'Ann') returning id",
      [ORG],
    );
    const ann = { organizationId: ORG, programId, personId };

    const denied = await asMember().execute(UPDATE, {
      input: { rowId: partnerId, patch: { agreementSignedOn: "2026-12-01" } },
    });
    expect(code(denied)).toBe("FORBIDDEN");
    expect(
      code(
        await asMember().execute(CREATE, {
          input: { partner: { ...ann, agreementSignedOn: "2026-12-01" } },
        }),
      ),
    ).toBe("FORBIDDEN");

    // Members still edit everything else
    expect(
      (
        await asMember().execute(UPDATE, {
          input: { rowId: partnerId, patch: { notes: "Met at a fair" } },
        })
      ).errors,
    ).toBeUndefined();
    expect((await asMember().execute(CREATE, { input: { partner: ann } })).errors)
      .toBeUndefined();

    const signed = await asOwner().execute<{
      updatePartner: { partner: { agreementSignedOn: string } };
    }>(UPDATE, {
      input: { rowId: partnerId, patch: { agreementSignedOn: "2026-12-01" } },
    });
    expect(signed.errors).toBeUndefined();
    expect(signed.data?.updatePartner.partner.agreementSignedOn).toBe(
      "2026-12-01",
    );
  });

  describe("owner digest", () => {
    const capture = () => {
      const sent: HeraldEmail[] = [];
      const send = async (_apiKey: string, email: HeraldEmail) => {
        sent.push(email);
      };
      return { sent, send };
    };

    test("goes to the workspace once a month, listing unsigned agreements", async () => {
      mockHerald();
      const { partnerId } = await seed({ signed: false });
      const { sent, send } = capture();

      // Only in the first days of the month
      expect(await sendOwnerDigests(ctx.db, "2026-12-04", send)).toBe(0);

      expect(await sendOwnerDigests(ctx.db, "2026-12-01", send)).toBe(1);
      expect(sent[0]).toMatchObject({
        to: "hello@matterforge.test",
        from: '"MatterForge" <hello@matterforge.test>',
        subject: "Partner program to-do for December 2026",
      });
      expect(sent[0]!.text).toContain("Agreements not signed yet\n- Jane Doe");

      // Not twice in a month
      expect(await sendOwnerDigests(ctx.db, "2026-12-02", send)).toBe(0);

      // Next month again, and quiet once signed
      expect(await sendOwnerDigests(ctx.db, "2027-01-01", send)).toBe(1);
      await ctx.pool.query(
        "update partner set agreement_signed_on = '2026-12-20' where id = $1",
        [partnerId],
      );
      expect(await sendOwnerDigests(ctx.db, "2027-02-01", send)).toBe(0);
      expect(sent).toHaveLength(2);
    });

    test("lists who is ready to pay and, in January, who needs a 1099-NEC at that year's threshold", async () => {
      mockHerald();
      const { programId, partnerId } = await seed();
      await owe(programId);
      const { sent, send } = capture();

      expect(await sendOwnerDigests(ctx.db, "2026-12-01", send)).toBe(1);
      expect(sent[0]!.text).toContain("Ready to pay\n- Jane Doe: $30.00");

      const paid = (amount: number, paidOn: string) =>
        ctx.pool.query(
          "insert into payout (organization_id, partner_id, amount, currency, paid_on, disclosure_checked, statement_sent_at) values ($1, $2, $3, 'USD', $4, true, now())",
          [ORG, partnerId, amount, paidOn],
        );

      const digestOn = async (day: string) => {
        await ctx.pool.query(
          "update partner_program set last_digest_on = null where organization_id = $1",
          [ORG],
        );
        return sendOwnerDigests(ctx.db, day, send);
      };

      // $650 in 2025 needs a form ($600 threshold)
      await paid(650, "2025-12-10");
      expect(await digestOn("2026-01-01")).toBe(1);
      expect(sent[1]!.text).toContain(
        "1099-NEC forms for 2025\n- Jane Doe: $650.00 paid",
      );
      expect(sent[1]!.text).toContain("paid $600 or more in 2025");

      // $650 in 2026 does not ($2,000 threshold), and there is nothing else to say
      await paid(650, "2026-12-10");
      expect(await digestOn("2027-01-01")).toBe(0);

      // $2,100 in 2026 does
      await paid(1450, "2026-12-20");
      expect(await digestOn("2027-01-01")).toBe(1);
      expect(sent[2]!.text).toContain(
        "1099-NEC forms for 2026\n- Jane Doe: $2,100.00 paid",
      );
      expect(sent[2]!.text).toContain("paid $2,000 or more in 2026");
    });

    test("in January, counts one person's pay across programs and what they were given instead of cash", async () => {
      mockHerald();
      const { partnerId } = await seed();
      const { sent, send } = capture();
      const personId = (
        await ctx.pool.query<{ person_id: string }>(
          "select person_id from partner where id = $1",
          [partnerId],
        )
      ).rows[0]!.person_id;

      // Jane is a partner in a second program of the workspace too
      const secondProgram = await one(
        "insert into partner_program (organization_id, name) values ($1, 'Ambassadors') returning id",
        [ORG],
      );
      const secondPartner = await one(
        "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status, agreement_signed_on) values ($1, $2, $3, '2026-10-01', 'received', '2026-10-01') returning id",
        [ORG, secondProgram, personId],
      );
      // Tom, given only products, worth more than the threshold
      const tomPerson = await one(
        "insert into person (organization_id, first_name, last_name) values ($1, 'Tom', 'Reed') returning id",
        [ORG],
      );
      const tom = await one(
        "insert into partner (organization_id, program_id, person_id, started_on) values ($1, $2, $3, '2026-10-01') returning id",
        [ORG, secondProgram, tomPerson],
      );

      const paid = (partner: string, amount: number, paidOn: string) =>
        ctx.pool.query(
          "insert into payout (organization_id, partner_id, amount, currency, paid_on, disclosure_checked, statement_sent_at) values ($1, $2, $3, 'USD', $4, true, now())",
          [ORG, partner, amount, paidOn],
        );
      const given = (
        partner: string,
        kind: string,
        value: number,
        givenOn: string,
      ) =>
        ctx.pool.query(
          "insert into partner_non_cash_item (organization_id, partner_id, kind, description, retail_value, given_on) values ($1, $2, $3, 'Starter kit', $4, $5)",
          [ORG, partner, kind, value, givenOn],
        );

      // $900 + $800 cash in two programs, $300 of plan access: $2,000
      await paid(partnerId, 900, "2026-03-10");
      await paid(secondPartner, 800, "2026-11-10");
      await given(secondPartner, "plan_access", 300, "2026-06-01");
      // Given or paid in another year, or voided: not counted
      await given(partnerId, "product", 500, "2027-01-02");
      await given(partnerId, "product", 500, "2025-12-31");
      await ctx.pool.query(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on, voided_at) values ($1, $2, 700, 'USD', '2026-05-01', now())",
        [ORG, partnerId],
      );
      await given(tom, "product", 2100, "2026-08-01");

      expect(await sendOwnerDigests(ctx.db, "2027-01-01", send)).toBe(1);
      expect(sent[0]!.text).toContain(
        "1099-NEC forms for 2026\n- Jane Doe: $2,000.00 paid, $300.00 of it in free products or plan access\n- Tom Reed: $2,100.00 paid, $2,100.00 of it in free products or plan access",
      );
    });

    test("lists an ended partner's final payment and statements not sent", async () => {
      mockHerald();
      const { programId, partnerId } = await seed();
      // One $100 order at 15%: $15 owed, below the $25 minimum
      await importEtsyOrders(ctx.db, {
        organizationId: ORG,
        programId,
        files: [
          [HEADER, "11/02/26,1001,buyer-77,JANE10,USD,100.00,0.00,100.00,"].join(
            "\n",
          ),
        ],
        dryRun: false,
      });
      await approveCommissions(ctx.db, {
        organizationId: ORG,
        programId,
        asOf: "2026-12-05",
      });
      const { sent, send } = capture();

      expect(await sendOwnerDigests(ctx.db, "2026-12-01", send)).toBe(0);

      await ctx.pool.query(
        "update partner set status = 'removed', ended_on = '2026-11-30' where id = $1",
        [partnerId],
      );
      await ctx.pool.query(
        "insert into payout (organization_id, partner_id, amount, currency, paid_on, disclosure_checked) values ($1, $2, 5, 'USD', '2026-11-20', true)",
        [ORG, partnerId],
      );
      expect(await sendOwnerDigests(ctx.db, "2027-01-01", send)).toBe(1);
      expect(sent[0]!.text).toContain(
        "Ready to pay\n- Jane Doe: $10.00, final payment due",
      );
      expect(sent[0]!.text).toContain(
        "Payment statements not sent\n- Jane Doe: $5.00 paid Nov 20, 2026",
      );
    });

    test("asks for an export covering the hold plus a margin while commissions are pending", async () => {
      mockHerald();
      const { programId } = await seed();
      await importEtsyOrders(ctx.db, {
        organizationId: ORG,
        programId,
        files: [
          [HEADER, "11/20/26,1001,buyer-77,JANE10,USD,100.00,0.00,100.00,"].join(
            "\n",
          ),
        ],
        dryRun: false,
      });
      const { sent, send } = capture();

      expect(await sendOwnerDigests(ctx.db, "2026-12-01", send)).toBe(1);
      // 30-day hold plus 15 days
      expect(sent[0]!.text).toContain(
        "Import Etsy's Orders export covering Oct 17, 2026 through today",
      );
    });

    test("is retried after a failed send", async () => {
      mockHerald();
      await seed({ signed: false });
      const { sent, send } = capture();

      const failing = async () => {
        throw new Error("Herald is down");
      };
      expect(await sendOwnerDigests(ctx.db, "2026-12-01", failing)).toBe(0);
      expect(await sendOwnerDigests(ctx.db, "2026-12-02", send)).toBe(1);
      expect(sent).toHaveLength(1);
    });

    test("is not sent without a verified workspace email", async () => {
      mockHerald(["other.test"]);
      await seed({ signed: false });
      const { sent, send } = capture();

      expect(await sendOwnerDigests(ctx.db, "2026-12-01", send)).toBe(0);
      expect(sent).toHaveLength(0);
    });
  });
});
