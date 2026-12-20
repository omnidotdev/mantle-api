import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { HttpResponse, http } from "msw";

import { setModule } from "lib/modules";
import { sendPartnerOnboarding } from "lib/partners/onboarding";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

import type { ExecutionResult } from "graphql";

/**
 * Send onboarding: one Signet signing request with the program's agreement
 * and a W-9, only when an owner or admin asks for it. Signet is a mock here;
 * every address is a placeholder
 */

const SIGNET = "https://api.signet.test";
const ORG = "org-partner-onboarding";
const OTHER_ORG = "org-partner-onboarding-other";
const owner = {
  id: "gatekeeper-user-owner",
  email: "owner@matterforge.test",
  name: "Brian Owner",
};
const member = { id: "gatekeeper-user-member", email: "member@matterforge.test" };

const TERMS = [
  "# MatterForge Partner Agreement",
  "",
  "This agreement is between **MatterForge LLC** and **[PARTNER NAME]**, starting **[START DATE]**.",
  "",
  "- **Your code:** `[CODE]` gives your audience **[10]% off**.",
  "- Paid by **[PAYMENT METHOD]**.",
  "",
  "**MatterForge LLC**: ____________________  Date: __________",
  "",
  "**[PARTNER NAME]**: ____________________  Date: __________",
  "",
].join("\n");

const SEND = /* GraphQL */ `
  mutation ($input: SendPartnerOnboardingInput!) {
    sendPartnerOnboarding(input: $input) {
      partner {
        onboardingDocumentId
        onboardingSentOn
        taxFormStatus
        agreementSignedOn
      }
    }
  }
`;

interface SignetCall {
  headers: Headers;
  body: Record<string, unknown>;
}

/** A Signet that accepts every send, keeping each one */
const mockSignet = (
  respond: () => Response = () =>
    HttpResponse.json(
      {
        ok: true,
        documentId: "doc-0001",
        status: "sent",
        documentUrl: "https://signet.test/documents/doc-0001",
      },
      { status: 201 },
    ),
) => {
  const calls: SignetCall[] = [];
  mswServer.use(
    http.post(`${SIGNET}/api/templates/:id/send`, async ({ request, params }) => {
      expect(params.id).toBe("w9");
      calls.push({
        headers: request.headers,
        body: (await request.json()) as Record<string, unknown>,
      });
      return respond();
    }),
  );
  return calls;
};

const errorCode = (result: ExecutionResult<unknown>) =>
  (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
    ?.extensions?.code;


/** The agreement as the partner got it: Signet prints the title over the text */
const sentAgreement = (cover: unknown): string => {
  const { title, text } = cover as { title: string; text: string };
  return `# ${title}\n\n${text}`;
};

describe("sendPartnerOnboarding", () => {
  const ctx = setupTestContext();
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  let programId: string;
  let partnerId: string;
  let personId: string;

  /** Partners on, a program with terms, and Jane (code JANE10) with an email */
  beforeEach(async () => {
    await setModule(ctx.db, ORG, "partners", true);
    await ctx.pool.query(
      "update organization_settings set company_name = 'MatterForge LLC' where organization_id = $1",
      [ORG],
    );
    programId = await one(
      "insert into partner_program (organization_id, name, terms, buyer_discount_percent) values ($1, 'MatterForge Partners', $2, 10) returning id",
      [ORG, TERMS],
    );
    personId = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Jane', 'Doe', $2) returning id",
      [ORG, ["jane@example.com"]],
    );
    partnerId = await one(
      "insert into partner (organization_id, program_id, person_id, started_on, payout_method) values ($1, $2, $3, '2026-10-01', 'PayPal') returning id",
      [ORG, programId, personId],
    );
    await ctx.pool.query(
      "insert into referral_code (organization_id, partner_id, code) values ($1, $2, 'JANE10')",
      [ORG, partnerId],
    );
  });

  const partnerRow = async () =>
    (
      await ctx.pool.query(
        "select onboarding_document_id, onboarding_sent_on::text, tax_form_status, agreement_signed_on::text from partner where id = $1",
        [partnerId],
      )
    ).rows[0];

  test("an owner's click sends one request with the agreement and a W-9", async () => {
    const calls = mockSignet();

    const result = await asOwner().execute<{
      sendPartnerOnboarding: {
        partner: {
          onboardingDocumentId: string;
          onboardingSentOn: string;
          taxFormStatus: string;
          agreementSignedOn: string | null;
        };
      };
    }>(SEND, { input: { partnerId } });
    expect(result.errors).toBeUndefined();

    const today = new Date().toISOString().slice(0, 10);
    expect(result.data?.sendPartnerOnboarding.partner).toEqual({
      onboardingDocumentId: "doc-0001",
      onboardingSentOn: today,
      taxFormStatus: "requested",
      agreementSignedOn: null,
    });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.headers.get("x-signet-integration-key")).toBe(
      "test-signet-integration-key",
    );
    // The Gatekeeper user id (OIDC sub) of the person who clicked
    expect(call!.headers.get("x-signet-owner-id")).toBe(owner.id);
    expect(call!.headers.get("x-signet-owner-email")).toBe(owner.email);
    expect(
      decodeURIComponent(call!.headers.get("x-signet-owner-name") ?? ""),
    ).toBe(owner.name);
    expect(call!.headers.get("x-signet-organization-id")).toBe(ORG);

    const body = call!.body as {
      signers: unknown;
      name: string;
      verification: string;
      draft?: boolean;
      cover: { title: string; text: string };
      countersign: { label: string };
    };
    expect(body.signers).toEqual([
      { name: "Jane Doe", email: "jane@example.com" },
    ]);
    // The owner who clicked countersigns the agreement for the company, after
    // the partner; Signet adds them as the last signer, never on the W-9
    expect(body.countersign).toEqual({ label: "Brian Owner\nMatterForge LLC" });
    expect(body.name).toBe("MatterForge partner onboarding");
    expect(body.verification).toBe("email_otp");
    expect(body.draft).toBeFalsy();
    expect(body.cover.title).toBe("MatterForge Partner Agreement");
    // The partner's details are filled in, and Signet adds its own signature
    // and date lines in place of the blank ones
    expect(body.cover.text).toContain("**Jane Doe**, starting **October 1, 2026**");
    expect(body.cover.text).toContain("`JANE10` gives your audience **10% off**");
    expect(body.cover.text).toContain("Paid by **PayPal**");
    expect(body.cover.text).not.toContain("[");
    expect(body.cover.text).not.toContain("____");
    // the heading is the title, printed once
    expect(body.cover.text).not.toContain("# MatterForge Partner Agreement");

    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: "doc-0001",
      onboarding_sent_on: today,
      tax_form_status: "requested",
      agreement_signed_on: null,
    });
  });

  test("the signer and the agreement carry the full legal name, middle name included", async () => {
    await ctx.pool.query(
      "update person set first_name = 'Jane', middle_name = ' Quinn ', last_name = 'Doe' where id = $1",
      [personId],
    );
    const calls = mockSignet();

    const result = await asOwner().execute(SEND, { input: { partnerId } });
    expect(result.errors).toBeUndefined();

    const body = calls[0]!.body as {
      signers: unknown;
      cover: { text: string };
    };
    expect(body.signers).toEqual([
      { name: "Jane Quinn Doe", email: "jane@example.com" },
    ]);
    expect(body.cover.text).toContain("**Jane Quinn Doe**, starting");
  });

  test("the countersignature carries the workspace's signer title when set", async () => {
    await ctx.pool.query(
      "update organization_settings set signer_title = 'Owner' where organization_id = $1",
      [ORG],
    );
    const calls = mockSignet();

    const result = await asOwner().execute(SEND, { input: { partnerId } });
    expect(result.errors).toBeUndefined();
    expect((calls[0]!.body as { countersign: unknown }).countersign).toEqual({
      label: "Brian Owner\nOwner\nMatterForge LLC",
    });
  });

  test("a blank middle name leaves no gap in the signer's name", async () => {
    await ctx.pool.query("update person set middle_name = '  ' where id = $1", [
      personId,
    ]);
    const calls = mockSignet();

    const result = await asOwner().execute(SEND, { input: { partnerId } });
    expect(result.errors).toBeUndefined();
    expect((calls[0]!.body as { signers: unknown }).signers).toEqual([
      { name: "Jane Doe", email: "jane@example.com" },
    ]);
  });

  test("the owner's countersign link shows only while it waits for them", async () => {
    const SIGN_URL = /* GraphQL */ `
      query ($id: UUID!) {
        partner(rowId: $id) {
          onboardingSignUrl
        }
      }
    `;
    const signUrl = async () =>
      (
        await asOwner().execute<{
          partner: { onboardingSignUrl: string | null };
        }>(SIGN_URL, { id: partnerId })
      ).data?.partner.onboardingSignUrl;

    expect(await signUrl()).toBeNull();

    await ctx.pool.query(
      "update partner set onboarding_document_id = 'doc-0001', onboarding_sent_on = current_date where id = $1",
      [partnerId],
    );
    expect(await signUrl()).toBeNull();

    await ctx.pool.query(
      "update partner set onboarding_partner_signed_on = current_date where id = $1",
      [partnerId],
    );
    expect(await signUrl()).toBe("https://signet.test/documents/doc-0001/sign");

    await ctx.pool.query(
      "update partner set agreement_signed_on = current_date where id = $1",
      [partnerId],
    );
    expect(await signUrl()).toBeNull();
  });

  test("sends the agreement as the page shows it when given", async () => {
    const calls = mockSignet();
    const agreement = TERMS.replaceAll("[PARTNER NAME]", "Jane Doe")
      .replaceAll("[START DATE]", "October 1, 2026")
      .replaceAll("[CODE]", "JANE10")
      .replaceAll("[PAYMENT METHOD]", "Venmo")
      .replaceAll("[10]", "10");

    const result = await asOwner().execute(SEND, {
      input: { partnerId, agreement },
    });
    expect(result.errors).toBeUndefined();
    expect((calls[0]!.body.cover as { text: string }).text).toContain(
      "Paid by **Venmo**",
    );
  });

  test("a W-9 already on file stays received", async () => {
    mockSignet();
    await ctx.pool.query(
      "update partner set tax_form_status = 'received' where id = $1",
      [partnerId],
    );

    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    expect((await partnerRow())?.tax_form_status).toBe("received");
  });

  test("members, other workspaces and keys cannot send", async () => {
    const calls = mockSignet();

    expect(
      errorCode(
        await ctx
          .graphqlAs(member, [ORG], ["member"])
          .execute(SEND, { input: { partnerId } }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      errorCode(
        await ctx
          .graphqlAs(owner, [OTHER_ORG])
          .execute(SEND, { input: { partnerId } }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      errorCode(
        await ctx
          .graphqlAs({ id: "api_key:1", name: "API key", apiKeyId: "1" }, [ORG], [
            "admin",
          ])
          .execute(SEND, { input: { partnerId } }),
      ),
    ).toBe("FORBIDDEN");

    expect(calls).toHaveLength(0);
    expect((await partnerRow())?.onboarding_document_id).toBeNull();
  });

  test("refuses while Partners is off", async () => {
    const calls = mockSignet();
    await setModule(ctx.db, ORG, "partners", false);

    expect(
      errorCode(await asOwner().execute(SEND, { input: { partnerId } })),
    ).toBe("MODULE_DISABLED");
    expect(calls).toHaveLength(0);
  });

  test("refuses a partner without an email, a program without terms, a signed or removed partner", async () => {
    const calls = mockSignet();
    const send = async () =>
      errorCode(await asOwner().execute(SEND, { input: { partnerId } }));

    await ctx.pool.query("update person set emails = null where id = $1", [
      personId,
    ]);
    expect(await send()).toBe("PARTNER_NO_EMAIL");
    await ctx.pool.query(
      "update person set emails = array['jane@example.com'] where id = $1",
      [personId],
    );

    await ctx.pool.query("update partner_program set terms = '  ' where id = $1", [
      programId,
    ]);
    expect(await send()).toBe("NO_AGREEMENT");
    await ctx.pool.query("update partner_program set terms = $2 where id = $1", [
      programId,
      TERMS,
    ]);

    await ctx.pool.query(
      "update partner set agreement_signed_on = '2026-11-01' where id = $1",
      [partnerId],
    );
    expect(await send()).toBe("ALREADY_SIGNED");
    await ctx.pool.query(
      "update partner set agreement_signed_on = null, status = 'removed', ended_on = '2026-12-01' where id = $1",
      [partnerId],
    );
    expect(await send()).toBe("PARTNER_REMOVED");

    expect(calls).toHaveLength(0);
  });

  test("refuses an agreement with blanks left to fill", async () => {
    const calls = mockSignet();
    await ctx.pool.query("delete from referral_code where partner_id = $1", [
      partnerId,
    ]);

    const result = await asOwner().execute(SEND, { input: { partnerId } });
    expect(errorCode(result)).toBe("AGREEMENT_INCOMPLETE");
    expect(result.errors?.[0]?.message).toContain("[CODE]");
    expect(calls).toHaveLength(0);
  });

  test("sends once: a request already out is refused", async () => {
    const calls = mockSignet();

    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    expect(
      errorCode(await asOwner().execute(SEND, { input: { partnerId } })),
    ).toBe("ONBOARDING_OUTSTANDING");

    // Two clicks at once still send one request
    await ctx.pool.query(
      "update partner set onboarding_document_id = null, onboarding_sent_on = null where id = $1",
      [partnerId],
    );
    const both = await Promise.all([
      asOwner().execute(SEND, { input: { partnerId } }),
      asOwner().execute(SEND, { input: { partnerId } }),
    ]);
    expect(both.filter((r) => !r.errors)).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  test("a Signet error is a plain message and records nothing", async () => {
    mockSignet(() =>
      HttpResponse.json({ error: "temporarily_unavailable" }, { status: 503 }),
    );

    const result = await asOwner().execute(SEND, { input: { partnerId } });
    expect(errorCode(result)).toBe("SIGNET_UNAVAILABLE");
    expect(result.errors?.[0]?.message).toBe(
      "Signet is not available right now. Try again in a few minutes.",
    );
    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: null,
      tax_form_status: "missing",
    });

    mockSignet(() =>
      HttpResponse.json({ error: "invalid_signers" }, { status: 400 }),
    );
    const invalid = await asOwner().execute(SEND, { input: { partnerId } });
    expect(errorCode(invalid)).toBe("SIGNET_REFUSED");
    expect(invalid.errors?.[0]?.message).not.toContain("invalid_signers");
  });

  test("without Signet configured, nothing is sent", async () => {
    const calls = mockSignet();

    await expect(
      sendPartnerOnboarding(
        ctx.db,
        {
          organizationId: ORG,
          partnerId,
          owner: { id: owner.id, email: owner.email },
        },
        { config: null },
      ),
    ).rejects.toMatchObject({ code: "ONBOARDING_UNAVAILABLE" });
    expect(calls).toHaveLength(0);
  });
  const snapshotRow = async () =>
    (
      await ctx.pool.query(
        `select agreement_text, agreement_sha256, agreement_version,
                agreement_sent_at, onboarding_request_key
           from partner where id = $1`,
        [partnerId],
      )
    ).rows[0] as {
      agreement_text: string | null;
      agreement_sha256: string | null;
      agreement_version: string | null;
      agreement_sent_at: Date | string | null;
      onboarding_request_key: string | null;
    };

  test("keeps the exact agreement sent, with its hash and version", async () => {
    const calls = mockSignet();
    await ctx.pool.query("update partner_program set terms = $2 where id = $1", [
      programId,
      `${TERMS}\n**Version 2026-12**\n`,
    ]);

    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();

    const sentText = sentAgreement(calls[0]!.body.cover);
    const row = await snapshotRow();
    expect(row.agreement_text).toBe(sentText);
    expect(row.agreement_sha256).toBe(
      createHash("sha256").update(sentText, "utf8").digest("hex"),
    );
    expect(row.agreement_version).toBe("2026-12");
    expect(row.agreement_sent_at).not.toBeNull();
    // Confirmed by Signet, so no key is kept for a retry
    expect(row.onboarding_request_key).toBeNull();

    const READ = /* GraphQL */ `
      query ($id: UUID!) {
        partner(rowId: $id) {
          agreementText
          agreementSha256
          agreementVersion
          agreementSentAt
        }
      }
    `;
    const read = await asOwner().execute<{
      partner: { agreementText: string; agreementVersion: string };
    }>(READ, { id: partnerId });
    expect(read.errors).toBeUndefined();
    expect(read.data?.partner.agreementText).toBe(sentText);
    expect(read.data?.partner.agreementVersion).toBe("2026-12");
  });

  test("an agreement without a version line keeps no version", async () => {
    mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    expect((await snapshotRow()).agreement_version).toBeNull();
  });

  test("a payment method reads mid-sentence, acronyms kept", async () => {
    const calls = mockSignet();
    await ctx.pool.query(
      "update partner set payout_method = 'Bank transfer (ACH)' where id = $1",
      [partnerId],
    );

    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    expect((calls[0]!.body.cover as { text: string }).text).toContain(
      "Paid by **bank transfer (ACH)**",
    );
  });

  test("a retry after a timeout reuses the document Signet created", async () => {
    let created = false;
    const calls = mockSignet(() => {
      // Signet created the document and emailed the link, but Mantle gave
      // up before the answer arrived
      if (!created) {
        created = true;
        return HttpResponse.error();
      }
      return HttpResponse.json({
        ok: true,
        documentId: "doc-0001",
        status: "sent",
        documentUrl: "https://signet.test/documents/doc-0001",
        replayed: true,
      });
    });

    const first = await asOwner().execute(SEND, { input: { partnerId } });
    expect(errorCode(first)).toBe("SIGNET_UNAVAILABLE");
    const pending = await snapshotRow();
    expect(pending.onboarding_request_key).toMatch(
      new RegExp(`^partner-onboarding:${partnerId}:`),
    );
    expect(pending.agreement_text).toBe(sentAgreement(calls[0]!.body.cover));
    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: null,
      onboarding_sent_on: null,
    });

    // The program's terms change before the retry: the retry is still the
    // same request, so Signet can answer with the document it created
    await ctx.pool.query("update partner_program set terms = $2 where id = $1", [
      programId,
      TERMS.replace("Paid by", "Paid monthly by"),
    ]);

    const retry = await asOwner().execute(SEND, { input: { partnerId } });
    expect(retry.errors).toBeUndefined();

    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers.get("idempotency-key")).toBe(
      pending.onboarding_request_key,
    );
    expect(calls[0]!.headers.get("idempotency-key")).toBe(
      pending.onboarding_request_key,
    );
    expect(calls[1]!.body.cover).toEqual(calls[0]!.body.cover);

    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: "doc-0001",
      tax_form_status: "requested",
    });
    const recorded = await snapshotRow();
    expect(recorded.onboarding_request_key).toBeNull();
    expect(recorded.agreement_text).toBe(pending.agreement_text);
  });

  test("a send Signet refused outright starts over with a new key", async () => {
    const refused = mockSignet(() =>
      HttpResponse.json({ error: "invalid_signers" }, { status: 400 }),
    );
    expect(
      errorCode(await asOwner().execute(SEND, { input: { partnerId } })),
    ).toBe("SIGNET_REFUSED");
    expect(await snapshotRow()).toMatchObject({
      onboarding_request_key: null,
      agreement_text: null,
    });

    const calls = mockSignet();
    expect((await asOwner().execute(SEND, { input: { partnerId } })).errors)
      .toBeUndefined();
    expect(calls[0]!.headers.get("idempotency-key")).not.toBe(
      refused[0]!.headers.get("idempotency-key"),
    );
  });

  test("Signet still sending an earlier request asks to wait, keeping the key", async () => {
    mockSignet(() =>
      HttpResponse.json(
        { ok: false, error: "idempotency_in_progress" },
        { status: 409 },
      ),
    );
    const result = await asOwner().execute(SEND, { input: { partnerId } });
    expect(errorCode(result)).toBe("SIGNET_UNAVAILABLE");
    expect(result.errors?.[0]?.message).toBe(
      "Signet is still sending this request. Refresh in a minute.",
    );
    expect((await snapshotRow()).onboarding_request_key).not.toBeNull();
  });
});
