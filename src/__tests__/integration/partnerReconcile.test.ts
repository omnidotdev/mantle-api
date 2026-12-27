import { beforeEach, describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { reconcileOnboarding } from "lib/partners/reconcileOnboarding";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

/**
 * The hourly reconcile with Signet: a request whose events were lost is
 * brought in line with what Signet says, through the webhook's own updates,
 * and running it again changes nothing. Signet is a mock here; every address
 * is a placeholder
 */

const SIGNET = "https://api.signet.test";
const APP = "https://signet.test";
const ORG = "org-partner-reconcile";
const DOC = "21111111-2222-4333-8444-555555555555";
const KEY = "partner-onboarding:partner:key-0001";
const config = { apiUrl: SIGNET, integrationKey: "test-signet-integration-key" };

interface SignerStatus {
  orderIndex: number;
  status: string;
  signedAt: string | null;
}

/** A Signet answering for one document's status, keeping each read */
const mockStatus = (
  status: string,
  signers: SignerStatus[],
  completedAt: string | null = null,
) => {
  const reads: Headers[] = [];
  mswServer.use(
    http.get(
      `${SIGNET}/api/integrations/documents/:id`,
      ({ request, params }) => {
        reads.push(request.headers);
        if (params.id !== DOC)
          return HttpResponse.json({ ok: false, error: "not_found" }, { status: 404 });
        return HttpResponse.json({
          ok: true,
          documentId: DOC,
          status,
          completedAt,
          signers,
        });
      },
    ),
  );
  return reads;
};

const partnerSigned = { orderIndex: 0, status: "signed", signedAt: "2026-12-12T18:00:00.000Z" };
const ownerSigned = { orderIndex: 1, status: "signed", signedAt: "2026-12-14T21:30:00.000Z" };
const ownerPending = { orderIndex: 1, status: "pending", signedAt: null };

describe("reconcileOnboarding", () => {
  const ctx = setupTestContext();
  let partnerId: string;

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

  // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
  const run = () => reconcileOnboarding(ctx.db as any, { config, appUrl: APP });

  beforeEach(async () => {
    const programId = await one(
      "insert into partner_program (organization_id, name) values ($1, 'Creators') returning id",
      [ORG],
    );
    const personId = await one(
      "insert into person (organization_id, first_name, emails) values ($1, 'Jane', $2) returning id",
      [ORG, ["jane@example.com"]],
    );
    partnerId = await one(
      `insert into partner (organization_id, program_id, person_id, started_on, tax_form_status,
                            onboarding_document_id, onboarding_sent_on, agreement_text,
                            agreement_sha256, agreement_sent_at)
       values ($1, $2, $3, '2026-10-01', 'requested', $4, '2026-12-10', 'Agreement', 'abc', '2026-12-10T12:00:00Z')
       returning id`,
      [ORG, programId, personId, DOC],
    );
  });

  const partnerRow = async () =>
    (
      await ctx.pool.query(
        `select agreement_signed_on::text, tax_form_status, tax_form_received_on::text,
                tax_form_url, onboarding_document_id, onboarding_sent_on::text,
                onboarding_partner_signed_on::text, onboarding_request_key,
                agreement_text
           from partner where id = $1`,
        [partnerId],
      )
    ).rows[0];

  test("a completed request whose events were lost is recorded as signed, once", async () => {
    const reads = mockStatus(
      "completed",
      [partnerSigned, ownerSigned],
      "2026-12-14T21:30:00.000Z",
    );

    expect(await run()).toEqual({ reconciled: 1, failed: 0 });
    const signed = {
      agreement_signed_on: "2026-12-14",
      tax_form_status: "received",
      tax_form_received_on: "2026-12-14",
      tax_form_url: `${APP}/documents/${DOC}`,
      onboarding_document_id: DOC,
      onboarding_sent_on: "2026-12-10",
      onboarding_partner_signed_on: "2026-12-12",
      onboarding_request_key: null,
      agreement_text: "Agreement",
    };
    expect(await partnerRow()).toEqual(signed);

    // Read with Mantle's key and the workspace alone, no person
    expect(reads[0]!.get("x-signet-integration-key")).toBe(
      "test-signet-integration-key",
    );
    expect(reads[0]!.get("x-signet-organization-id")).toBe(ORG);
    expect(reads[0]!.get("x-signet-owner-id")).toBeNull();

    // A signed request is no longer asked about, and nothing changes
    expect(await run()).toEqual({ reconciled: 0, failed: 0 });
    expect(reads).toHaveLength(1);
    expect(await partnerRow()).toEqual(signed);
  });

  test("the partner's lost signature is recorded, then nothing until it completes", async () => {
    mockStatus("sent", [partnerSigned, ownerPending]);

    expect(await run()).toEqual({ reconciled: 1, failed: 0 });
    expect(await partnerRow()).toMatchObject({
      onboarding_partner_signed_on: "2026-12-12",
      agreement_signed_on: null,
      tax_form_status: "requested",
    });

    expect(await run()).toEqual({ reconciled: 0, failed: 0 });
  });

  test("a voided or expired request reopens Send onboarding", async () => {
    mockStatus("expired", [{ ...partnerSigned, status: "pending", signedAt: null }, ownerPending]);

    expect(await run()).toEqual({ reconciled: 1, failed: 0 });
    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: null,
      onboarding_sent_on: null,
      tax_form_status: "missing",
      agreement_text: null,
    });
  });

  test("a request still waiting, or one Signet does not hold, is left as it is", async () => {
    mockStatus("sent", [{ orderIndex: 0, status: "pending", signedAt: null }, ownerPending]);
    const before = await partnerRow();
    expect(await run()).toEqual({ reconciled: 0, failed: 0 });
    expect(await partnerRow()).toEqual(before);

    await ctx.pool.query(
      "update partner set onboarding_document_id = 'doc-unknown' where id = $1",
      [partnerId],
    );
    expect(await run()).toEqual({ reconciled: 0, failed: 0 });
    expect((await partnerRow())?.onboarding_document_id).toBe("doc-unknown");
  });

  test("a Signet that cannot be reached is logged and nothing changes", async () => {
    mswServer.use(
      http.get(`${SIGNET}/api/integrations/documents/:id`, () =>
        HttpResponse.error(),
      ),
    );
    const before = await partnerRow();
    expect(await run()).toEqual({ reconciled: 0, failed: 1 });
    expect(await partnerRow()).toEqual(before);

    mswServer.use(
      http.get(`${SIGNET}/api/integrations/documents/:id`, () =>
        HttpResponse.json({ ok: false, error: "internal_error" }, { status: 500 }),
      ),
    );
    expect(await run()).toEqual({ reconciled: 0, failed: 1 });
  });

  test("without Signet configured, nothing is asked", async () => {
    const reads = mockStatus("completed", [partnerSigned, ownerSigned]);
    expect(
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      await reconcileOnboarding(ctx.db as any, { config: null }),
    ).toEqual({ reconciled: 0, failed: 0 });
    expect(reads).toHaveLength(0);
  });

  describe("a send Signet never confirmed", () => {
    beforeEach(async () => {
      await ctx.pool.query(
        `update partner set onboarding_document_id = null, onboarding_sent_on = null,
                tax_form_status = 'missing', onboarding_request_key = $2,
                agreement_sent_at = now() - interval '1 hour',
                updated_at = now() - interval '10 minutes'
          where id = $1`,
        [partnerId, KEY],
      );
    });

    const mockKey = (respond: () => Response) => {
      const lookups: string[] = [];
      mswServer.use(
        http.get(`${SIGNET}/api/integrations/idempotency-keys/:key`, ({ params }) => {
          lookups.push(String(params.key));
          return respond();
        }),
      );
      return lookups;
    };

    test("is tracked once Signet shows the document it created", async () => {
      const lookups = mockKey(() =>
        HttpResponse.json({ ok: true, documentId: DOC, status: "sent" }),
      );
      mockStatus("sent", [{ orderIndex: 0, status: "pending", signedAt: null }, ownerPending]);

      expect((await run()).reconciled).toBe(1);
      expect(lookups).toEqual([KEY]);
      expect(await partnerRow()).toMatchObject({
        onboarding_document_id: DOC,
        onboarding_request_key: null,
        onboarding_sent_on: expect.any(String),
        tax_form_status: "requested",
        agreement_text: "Agreement",
      });

      expect(await run()).toEqual({ reconciled: 0, failed: 0 });
    });

    test("is kept for a retry while Signet has not seen it, and dropped after its window", async () => {
      mockKey(() =>
        HttpResponse.json({ ok: false, error: "not_found" }, { status: 404 }),
      );

      expect(await run()).toEqual({ reconciled: 0, failed: 0 });
      expect((await partnerRow())?.onboarding_request_key).toBe(KEY);

      await ctx.pool.query(
        "update partner set agreement_sent_at = now() - interval '25 hours' where id = $1",
        [partnerId],
      );
      expect((await run()).reconciled).toBe(1);
      expect(await partnerRow()).toMatchObject({
        onboarding_request_key: null,
        agreement_text: null,
      });
    });

    test("is dropped when the document it created was already voided", async () => {
      mockKey(() =>
        HttpResponse.json({ ok: true, documentId: DOC, status: "voided" }),
      );
      expect((await run()).reconciled).toBe(1);
      expect(await partnerRow()).toMatchObject({
        onboarding_document_id: null,
        onboarding_request_key: null,
        agreement_text: null,
      });
    });

    test("is left alone while a send is in flight", async () => {
      const lookups = mockKey(() =>
        HttpResponse.json({ ok: true, documentId: DOC, status: "sent" }),
      );
      await ctx.pool.query(
        "update partner set onboarding_sent_on = current_date, updated_at = now() where id = $1",
        [partnerId],
      );
      expect(await run()).toEqual({ reconciled: 0, failed: 0 });
      expect(lookups).toHaveLength(0);
    });
  });
});
