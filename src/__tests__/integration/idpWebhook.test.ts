import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import {
  apiKeyTable,
  channelConnectionTable,
  channelOrderLineTable,
  channelOrderTable,
  companyMemberTable,
  companyTable,
  creditTransactionTable,
  invoiceLineItemTable,
  invoiceTable,
  organizationSettingsTable,
  partnerApplicationTable,
  partnerNonCashItemTable,
  partnerProductPickTable,
  partnerProgramTable,
  partnerTable,
  paymentTable,
  pendingAdjustmentTable,
  personTable,
  productTable,
  productVariantTable,
  quoteLineItemTable,
  quoteTable,
  supplierTable,
} from "lib/db/schema";
import { createIdpWebhook } from "lib/idp/idpWebhook";
import { setupTestContext } from "test/setup/testContext";

const SECRET = "test-idp-secret";
const ORG = "org-deleted";
const OTHER_ORG = "org-kept";

const sign = (body: string) =>
  createHmac("sha256", SECRET).update(body).digest("hex");

// The flat shape Vortex delivers (IDP_EVENT_TRANSFORM)
const deleted = (organizationId: string) => ({
  eventType: "organization.deleted",
  organizationId,
  timestamp: new Date().toISOString(),
});

describe("POST /webhooks/idp organization.deleted", () => {
  const ctx = setupTestContext();

  // The shared reset leaves these workspace tables alone
  beforeEach(async () => {
    const { db } = ctx;
    for (const table of [
      supplierTable,
      channelConnectionTable,
      organizationSettingsTable,
    ]) {
      await db
        .delete(table)
        .where(inArray(table.organizationId, [ORG, OTHER_ORG]));
    }
  });

  const post = (
    body: unknown,
    { signature, secret = SECRET }: { signature?: string | null; secret?: string } = {},
  ) => {
    const raw = JSON.stringify(body);
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    return createIdpWebhook({ db: ctx.db as any, webhookSecret: secret }).handle(
      new Request("http://localhost/webhooks/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(signature === null
            ? {}
            : { "x-idp-signature": signature ?? sign(raw) }),
        },
        body: raw,
      }),
    );
  };

  /** One row in each of the workspace's tables, wired together */
  const seed = async (organizationId: string) => {
    const { db } = ctx;
    const [company] = await db
      .insert(companyTable)
      .values({ organizationId, name: "Acme" })
      .returning();
    const [person] = await db
      .insert(personTable)
      .values({ organizationId, firstName: "Ada", lastName: "Lovelace" })
      .returning();
    const [supplier] = await db
      .insert(supplierTable)
      .values({ organizationId, name: "Parts Co" })
      .returning();
    if (!company || !person || !supplier) throw new Error("seed failed");
    await db
      .insert(companyMemberTable)
      .values({ companyId: company.id, personId: person.id });
    const [product] = await db
      .insert(productTable)
      .values({ organizationId, name: "Widget", supplierId: supplier.id })
      .returning();
    const [invoice] = await db
      .insert(invoiceTable)
      .values({
        organizationId,
        invoiceNumber: `INV-${organizationId}`,
        issueDate: "2026-08-01",
        companyId: company.id,
        contactId: person.id,
      })
      .returning();
    const [quote] = await db
      .insert(quoteTable)
      .values({
        organizationId,
        quoteNumber: `Q-${organizationId}`,
        title: "Build",
        validUntil: "2026-09-01",
        companyId: company.id,
        contactId: person.id,
        convertedInvoiceId: invoice?.id,
      })
      .returning();
    if (!product || !invoice || !quote) throw new Error("seed failed");
    const line = {
      description: "Widget",
      quantity: "1",
      unitPrice: "100.00",
      amount: "100.00",
      productId: product.id,
    };
    await db.insert(invoiceLineItemTable).values({ ...line, invoiceId: invoice.id });
    await db.insert(quoteLineItemTable).values({ ...line, quoteId: quote.id });
    const [payment] = await db
      .insert(paymentTable)
      .values({ invoiceId: invoice.id, amount: "120.00", paidAt: "2026-08-02" })
      .returning();
    await db.insert(creditTransactionTable).values({
      organizationId,
      amount: "20.00",
      kind: "overpayment",
      invoiceId: invoice.id,
      paymentId: payment?.id,
    });
    await db.insert(channelConnectionTable).values({
      organizationId,
      provider: "etsy",
      credentials: { accessToken: "secret" },
    });
    await db.insert(organizationSettingsTable).values({ organizationId });
    await db.insert(apiKeyTable).values({
      organizationId,
      name: "Herald",
      prefix: "mk_seed00",
      keyHash: `hash-${organizationId}`,
    });
    const [variant] = await db
      .insert(productVariantTable)
      .values({ organizationId, productId: product.id, sku: "W-1" })
      .returning();
    const [channelOrder] = await db
      .insert(channelOrderTable)
      .values({
        organizationId,
        provider: "manual",
        externalId: `order-${organizationId}`,
        status: "paid",
        placedAt: "2026-08-03T00:00:00Z",
      })
      .returning();
    if (!variant || !channelOrder) throw new Error("seed failed");
    await db.insert(channelOrderLineTable).values({
      channelOrderId: channelOrder.id,
      externalId: "line-1",
      productVariantId: variant.id,
      quantity: 1,
      unitPrice: "100.00",
    });
    const [program] = await db
      .insert(partnerProgramTable)
      .values({ organizationId, name: "Partners" })
      .returning();
    if (!program) throw new Error("seed failed");
    const [partner] = await db
      .insert(partnerTable)
      .values({ organizationId, programId: program.id, personId: person.id })
      .returning();
    if (!partner) throw new Error("seed failed");
    // Restricts its partner, so a missed delete fails the whole transaction
    await db.insert(partnerNonCashItemTable).values({
      organizationId,
      partnerId: partner.id,
      kind: "product",
      description: "Starter kit",
      retailValue: "40.00",
      givenOn: "2026-08-04",
    });
    await db.insert(partnerApplicationTable).values({
      organizationId,
      programId: program.id,
      partnerId: partner.id,
      name: "Grace Hopper",
      email: "grace@example.com",
      message: "I would love to join",
    });
    await db.insert(partnerProductPickTable).values({
      organizationId,
      partnerId: partner.id,
      kind: "collection",
      value: "Spring",
    });
    await db.insert(pendingAdjustmentTable).values({
      organizationId,
      channel: "omni",
      externalOrderId: `inv-${organizationId}`,
    });
    return {
      invoiceId: invoice.id,
      companyId: company.id,
      channelOrderId: channelOrder.id,
    };
  };

  // Rows `seed` adds to tables keyed by organization_id
  const SEEDED = 18;

  const countOrg = async (organizationId: string) => {
    const { db } = ctx;
    const tables = [
      companyTable,
      personTable,
      supplierTable,
      productTable,
      invoiceTable,
      quoteTable,
      creditTransactionTable,
      channelConnectionTable,
      organizationSettingsTable,
      apiKeyTable,
      productVariantTable,
      channelOrderTable,
      partnerProgramTable,
      partnerTable,
      partnerNonCashItemTable,
      partnerApplicationTable,
      partnerProductPickTable,
      pendingAdjustmentTable,
    ] as const;
    let total = 0;
    for (const table of tables) {
      total += (
        await db
          .select({ id: table.id })
          .from(table)
          .where(eq(table.organizationId, organizationId))
      ).length;
    }
    return total;
  };

  test("deletes everything the workspace keeps, children included", async () => {
    const { invoiceId, companyId, channelOrderId } = await seed(ORG);
    expect(await countOrg(ORG)).toBe(SEEDED);

    const res = await post(deleted(ORG));
    expect(res.status).toBe(200);

    const { db } = ctx;
    expect(await countOrg(ORG)).toBe(0);
    expect(
      await db
        .select()
        .from(paymentTable)
        .where(eq(paymentTable.invoiceId, invoiceId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(invoiceLineItemTable)
        .where(eq(invoiceLineItemTable.invoiceId, invoiceId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(companyMemberTable)
        .where(eq(companyMemberTable.companyId, companyId)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(channelOrderLineTable)
        .where(eq(channelOrderLineTable.channelOrderId, channelOrderId)),
    ).toHaveLength(0);
  });

  test("leaves another workspace untouched", async () => {
    await seed(ORG);
    await seed(OTHER_ORG);

    await post(deleted(ORG));

    expect(await countOrg(OTHER_ORG)).toBe(SEEDED);
  });

  test("is idempotent: a redelivery acks 200", async () => {
    await seed(ORG);
    expect((await post(deleted(ORG))).status).toBe(200);
    expect((await post(deleted(ORG))).status).toBe(200);
  });

  test("refuses an unsigned or forged call (401) and deletes nothing", async () => {
    await seed(ORG);
    expect((await post(deleted(ORG), { signature: null })).status).toBe(401);
    expect((await post(deleted(ORG), { signature: "deadbeef" })).status).toBe(
      401,
    );
    expect(await countOrg(ORG)).toBe(SEEDED);
  });

  test("fails closed (503) when no secret is configured", async () => {
    await seed(ORG);
    expect((await post(deleted(ORG), { secret: "" })).status).toBe(503);
    expect(await countOrg(ORG)).toBe(SEEDED);
  });

  test("rejects an event without an organization id (400)", async () => {
    expect((await post({ eventType: "organization.deleted" })).status).toBe(
      400,
    );
  });
});
