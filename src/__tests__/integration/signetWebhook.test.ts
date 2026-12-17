import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { createSignetWebhook } from "lib/partners/signetWebhook";
import { setupTestContext } from "test/setup/testContext";

/**
 * Signet's document events, delivered by Vortex: a completed onboarding
 * request records the agreement as signed and the W-9 as on file; a voided
 * one reopens Send onboarding. Neither sends anything
 */

const SECRET = "test-signet-events-secret";
const APP = "https://signet.test";
const ORG = "org-signet-events";
const OTHER_ORG = "org-signet-events-other";
const DOC = "11111111-2222-4333-8444-555555555555";

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

// The CloudEvents envelope Vortex delivers (payloadMode "envelope")
const event = (
  type: string,
  data: Record<string, unknown>,
  time = "2026-12-14T21:30:00.000Z",
) => ({
  specversion: "1.0",
  type,
  source: "omni.signet",
  subject: data.documentId,
  id: crypto.randomUUID(),
  time,
  data,
});

const completed = (data: Record<string, unknown> = {}) =>
  event("signet.document.completed", {
    documentId: DOC,
    name: "MatterForge partner onboarding",
    ownerId: "gatekeeper-user-owner",
    organizationId: ORG,
    signerCount: 1,
    ...data,
  });

const voided = (reason = "declined", data: Record<string, unknown> = {}) =>
  event("signet.document.voided", {
    documentId: DOC,
    ownerId: "gatekeeper-user-owner",
    organizationId: ORG,
    reason,
    ...data,
  });

describe("POST /webhooks/signet", () => {
  const ctx = setupTestContext();
  let partnerId: string;

  const one = async (text: string, values: unknown[]) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;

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
      "insert into partner (organization_id, program_id, person_id, started_on, tax_form_status, onboarding_document_id, onboarding_sent_on) values ($1, $2, $3, '2026-10-01', 'requested', $4, '2026-12-10') returning id",
      [ORG, programId, personId, DOC],
    );
  });

  const post = (
    body: unknown,
    {
      signature,
      secret = SECRET,
      appUrl = APP,
    }: {
      signature?: string | null;
      secret?: string;
      appUrl?: string;
    } = {},
  ) => {
    const raw = JSON.stringify(body);
    return createSignetWebhook({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      webhookSecret: secret,
      appUrl,
    }).handle(
      new Request("http://localhost/webhooks/signet", {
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

  const partnerRow = async () =>
    (
      await ctx.pool.query(
        `select agreement_signed_on::text, tax_form_status, tax_form_received_on::text,
                tax_form_url, onboarding_document_id, onboarding_sent_on::text
           from partner where id = $1`,
        [partnerId],
      )
    ).rows[0];

  test("fails closed without a secret, and refuses a bad signature", async () => {
    expect((await post(completed(), { secret: "" })).status).toBe(503);
    expect((await post(completed(), { signature: null })).status).toBe(401);
    expect((await post(completed(), { signature: "00ff" })).status).toBe(401);
    expect((await partnerRow())?.agreement_signed_on).toBeNull();
  });

  test("a completed request records the agreement signed and the W-9 on file", async () => {
    const response = await post(completed());
    expect(response.status).toBe(200);

    const signed = {
      agreement_signed_on: "2026-12-14",
      tax_form_status: "received",
      tax_form_received_on: "2026-12-14",
      tax_form_url: `${APP}/documents/${DOC}`,
      onboarding_document_id: DOC,
      onboarding_sent_on: "2026-12-10",
    };
    expect(await partnerRow()).toEqual(signed);

    // Delivered again (a Vortex retry), nothing changes
    expect((await post(completed({}))).status).toBe(200);
    expect(
      (
        await post(
          event(
            "signet.document.completed",
            completed().data,
            "2026-12-20T00:00:00Z",
          ),
        )
      ).status,
    ).toBe(200);
    expect(await partnerRow()).toEqual(signed);
  });

  test("an event naming another workspace, or another document, changes nothing", async () => {
    expect(
      (await post(completed({ organizationId: OTHER_ORG }))).status,
    ).toBe(200);
    expect(
      (await post(completed({ documentId: crypto.randomUUID() }))).status,
    ).toBe(200);
    expect((await post(completed({ organizationId: undefined }))).status).toBe(
      200,
    );
    expect((await partnerRow())?.agreement_signed_on).toBeNull();
  });

  test("a voided request reopens Send onboarding", async () => {
    expect((await post(voided("expired"))).status).toBe(200);
    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: null,
      onboarding_sent_on: null,
      tax_form_status: "missing",
      agreement_signed_on: null,
    });
  });

  test("a voided request keeps a W-9 received another way", async () => {
    await ctx.pool.query(
      "update partner set tax_form_status = 'received' where id = $1",
      [partnerId],
    );
    await post(voided());
    expect(await partnerRow()).toMatchObject({
      onboarding_document_id: null,
      tax_form_status: "received",
    });
  });

  test("a document deleted after it was signed stays signed", async () => {
    await post(completed());
    expect((await post(voided("deleted"))).status).toBe(200);
    expect(await partnerRow()).toMatchObject({
      agreement_signed_on: "2026-12-14",
      tax_form_status: "received",
      onboarding_document_id: DOC,
    });
  });

  test("other events and unreadable bodies", async () => {
    expect(
      (await post(event("signet.document.sent", { documentId: DOC }))).status,
    ).toBe(200);
    const raw = "not json";
    const response = await createSignetWebhook({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      webhookSecret: SECRET,
      appUrl: APP,
    }).handle(
      new Request("http://localhost/webhooks/signet", {
        method: "POST",
        headers: { "x-vortex-signature": sign(raw) },
        body: raw,
      }),
    );
    expect(response.status).toBe(400);
    expect((await partnerRow())?.agreement_signed_on).toBeNull();
  });

  test("without Signet's app address the form is recorded without a link", async () => {
    await post(completed(), { appUrl: "" });
    expect(await partnerRow()).toMatchObject({
      agreement_signed_on: "2026-12-14",
      tax_form_status: "received",
      tax_form_url: null,
    });
  });
});
