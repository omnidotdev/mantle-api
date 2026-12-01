import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { eq } from "drizzle-orm";

import { personTable } from "lib/db/schema";
import { createHeraldOptOutWebhook } from "lib/people/heraldOptOutWebhook";
import { setupTestContext } from "test/setup/testContext";

const SECRET = "test-herald-events-secret";
const ORG = "org-optout";
const OTHER_ORG = "org-other";

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

// The CloudEvents envelope Vortex delivers (payloadMode "envelope")
const unsubscribed = (data: Record<string, unknown>) => ({
  specversion: "1.0",
  type: "herald.contact.unsubscribed",
  source: "omni.herald",
  id: crypto.randomUUID(),
  time: new Date().toISOString(),
  data,
});

describe("POST /webhooks/herald-events", () => {
  const ctx = setupTestContext();

  let personId: string;
  let otherOrgPersonId: string;

  beforeEach(async () => {
    const [person] = await ctx.db
      .insert(personTable)
      .values({
        organizationId: ORG,
        firstName: "Ada",
        emails: ["ada@example.com"],
        emailConsent: true,
      })
      .returning();
    const [other] = await ctx.db
      .insert(personTable)
      .values({
        organizationId: OTHER_ORG,
        firstName: "Grace",
        emails: ["grace@example.com"],
        emailConsent: true,
      })
      .returning();
    if (!person || !other) throw new Error("seed failed");
    personId = person.id;
    otherOrgPersonId = other.id;
  });

  const post = (
    body: unknown,
    {
      signature,
      secret = SECRET,
    }: { signature?: string | null; secret?: string } = {},
  ) => {
    const raw = JSON.stringify(body);
    return createHeraldOptOutWebhook({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      webhookSecret: secret,
    }).handle(
      new Request("http://localhost/webhooks/herald-events", {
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

  const consentOf = async (id: string) => {
    const [row] = await ctx.db
      .select({ emailConsent: personTable.emailConsent })
      .from(personTable)
      .where(eq(personTable.id, id));
    return row?.emailConsent;
  };

  const mantleOptOut = (overrides: Record<string, unknown> = {}) =>
    unsubscribed({
      tenantId: "tenant-1",
      organizationId: ORG,
      audienceId: "aud-1",
      audienceSource: "mantle",
      contactId: null,
      externalId: personId,
      address: "ada@example.com",
      ...overrides,
    });

  test("withdraws the person's email consent", async () => {
    const res = await post(mantleOptOut());

    expect(res.status).toBe(200);
    expect(await consentOf(personId)).toBe(false);
  });

  test("is idempotent when consent is already withdrawn", async () => {
    await post(mantleOptOut());
    const res = await post(mantleOptOut());

    expect(res.status).toBe(200);
    expect(await consentOf(personId)).toBe(false);
  });

  test("never touches a person in another workspace", async () => {
    const res = await post(mantleOptOut({ externalId: otherOrgPersonId }));

    expect(res.status).toBe(200);
    expect(await consentOf(otherOrgPersonId)).toBe(true);
  });

  test("ignores opt-outs from Herald's own audiences", async () => {
    const res = await post(
      unsubscribed({
        tenantId: "tenant-1",
        audienceId: "aud-1",
        contactId: "contact-1",
        externalId: personId,
        address: "ada@example.com",
      }),
    );

    expect(res.status).toBe(200);
    expect(await consentOf(personId)).toBe(true);
  });

  test("ignores other event types", async () => {
    const res = await post({
      ...mantleOptOut(),
      type: "herald.contact.created",
    });

    expect(res.status).toBe(200);
    expect(await consentOf(personId)).toBe(true);
  });

  test("rejects a bad signature", async () => {
    const res = await post(mantleOptOut(), { signature: "deadbeef" });

    expect(res.status).toBe(401);
    expect(await consentOf(personId)).toBe(true);
  });

  test("rejects a missing signature", async () => {
    const res = await post(mantleOptOut(), { signature: null });

    expect(res.status).toBe(401);
  });

  test("fails closed without a secret", async () => {
    const res = await post(mantleOptOut(), { secret: "" });

    expect(res.status).toBe(503);
    expect(await consentOf(personId)).toBe(true);
  });
});
