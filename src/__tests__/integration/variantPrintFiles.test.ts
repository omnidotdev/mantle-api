import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { createIdpWebhook } from "lib/idp/idpWebhook";
import { createPrintFileDownloadRoute } from "lib/printFiles/downloadRoute";
import { printFileKey } from "lib/printFiles/storage";
import { setupTestContext } from "test/setup/testContext";

import type { PrintFileStorage } from "lib/printFiles/storage";

/**
 * Variant print files (TEMPORARY until Foundry): the fields are readable by
 * the variant's workspace only and written only by the upload script, the
 * file streams only to a signed-in member of the variant's workspace (nothing
 * granting access goes in the URL), and a deleted workspace's files go with it
 */

const ORG_A = "org-a";
const ORG_B = "org-b";
const memberA = { id: "user-a", name: "A" };
const memberB = { id: "user-b", name: "B" };
const SHA = "c".repeat(64);
const BYTES = new TextEncoder().encode("solid bee\nendsolid bee\n");

/** In-memory stand-in for the bucket */
const fakeStorage = () => {
  const objects = new Map<string, Uint8Array>();
  const deletedPrefixes: string[] = [];
  const storage: PrintFileStorage = {
    exists: async (key) => objects.has(key),
    put: async (key, body) => {
      objects.set(key, body);
    },
    get: async (key) => {
      const body = objects.get(key);
      return body
        ? { body: new Blob([new Uint8Array(body)]).stream(), size: body.byteLength }
        : null;
    },
    delete: async (key) => {
      objects.delete(key);
    },
    deleteWithPrefix: async (prefix) => {
      deletedPrefixes.push(prefix);
      let n = 0;
      for (const key of [...objects.keys()]) {
        if (key.startsWith(prefix)) {
          objects.delete(key);
          n++;
        }
      }
      return n;
    },
  };
  return { storage, objects, deletedPrefixes };
};

describe("variant print files", () => {
  const ctx = setupTestContext();
  /** A variant in `org`, with a print file unless `withFile` is false */
  const seedVariant = async (org: string, withFile = true) => {
    const one = async (text: string, values: unknown[]) =>
      (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;
    const product = await one(
      "insert into product (organization_id, name) values ($1, 'Bee') returning id",
      [org],
    );
    const variant = await one(
      "insert into product_variant (organization_id, product_id, sku) values ($1, $2, '3DP-WALL-BEE') returning id",
      [org, product],
    );
    const key = printFileKey(org, variant, SHA);
    if (withFile) {
      await ctx.pool.query(
        `update product_variant
            set print_file_key = $2, print_file_sha256 = $3, print_file_size_bytes = $4,
                print_file_name = '3DP-WALL-BEE.stl', print_file_uploaded_at = now(),
                supplier_file_id = 'slant-1'
          where id = $1`,
        [variant, key, SHA, BYTES.byteLength],
      );
    }
    return { product, variant, key };
  };

  /** The download route, with the caller's workspaces standing in for a token */
  const download = (
    storage: PrintFileStorage | undefined,
    variantId: string,
    caller: { organizationIds: string[] } | null,
  ) =>
    createPrintFileDownloadRoute({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      getStorage: () => storage,
      authenticate: async () =>
        caller
          ? { observer: memberA, organizationIds: caller.organizationIds }
          : { observer: null, organizationIds: [] },
    }).handle(new Request(`http://localhost/print-files/${variantId}`));

  test("the owning workspace reads the print file fields; the key stays hidden", async () => {
    const { variant } = await seedVariant(ORG_A);
    const result = await ctx.graphqlAs(memberA, [ORG_A]).execute<{
      productVariant: Record<string, unknown>;
    }>(
      `query ($rowId: UUID!) { productVariant(rowId: $rowId) {
        printFileSha256 printFileSizeBytes printFileName printFileUploadedAt supplierFileId
      } }`,
      { rowId: variant },
    );
    expect(result.errors).toBeUndefined();
    expect(result.data?.productVariant).toMatchObject({
      printFileSha256: SHA,
      printFileSizeBytes: BYTES.byteLength,
      printFileName: "3DP-WALL-BEE.stl",
      supplierFileId: "slant-1",
    });

    const hidden = await ctx
      .graphqlAs(memberA, [ORG_A])
      .execute(`query ($rowId: UUID!) { productVariant(rowId: $rowId) { printFileKey } }`, {
        rowId: variant,
      });
    expect(hidden.errors?.[0]?.message).toContain("printFileKey");
  });

  test("another workspace reads none of it", async () => {
    await seedVariant(ORG_A);
    const result = await ctx
      .graphqlAs(memberB, [ORG_B])
      .execute<{ productVariants: { nodes: unknown[] } }>(
        "{ productVariants { nodes { printFileSha256 printFileName } } }",
      );
    expect(result.data?.productVariants.nodes).toEqual([]);
  });

  test("print file fields are written by the upload script only; the supplier file id is editable", async () => {
    const { variant } = await seedVariant(ORG_A);
    const asA = ctx.graphqlAs(memberA, [ORG_A]);

    const forged = await asA.execute(
      `mutation ($input: UpdateProductVariantInput!) { updateProductVariant(input: $input) { clientMutationId } }`,
      { input: { rowId: variant, patch: { printFileSha256: "d".repeat(64) } } },
    );
    expect(forged.errors).toBeDefined();

    const supplier = await asA.execute(
      `mutation ($input: UpdateProductVariantInput!) { updateProductVariant(input: $input) { productVariant { supplierFileId } } }`,
      { input: { rowId: variant, patch: { supplierFileId: "slant-2" } } },
    );
    expect(supplier.errors).toBeUndefined();
  });

  test("the database refuses a key outside the variant's own workspace and id", async () => {
    const { variant } = await seedVariant(ORG_A, false);
    const other = await seedVariant(ORG_B, false);

    await expect(
      ctx.pool.query(
        `update product_variant
            set print_file_key = $2, print_file_sha256 = $3, print_file_size_bytes = 1,
                print_file_name = 'x.stl', print_file_uploaded_at = now()
          where id = $1`,
        [variant, printFileKey(ORG_B, other.variant, SHA), SHA],
      ),
    ).rejects.toThrow("product_variant_print_file_key_check");

    // Recorded whole or not at all
    await expect(
      ctx.pool.query(
        "update product_variant set print_file_sha256 = $2 where id = $1",
        [variant, SHA],
      ),
    ).rejects.toThrow("product_variant_print_file_complete_check");
  });

  test("a download needs a signed-in member of the variant's workspace", async () => {
    const fake = fakeStorage();
    const { variant, key } = await seedVariant(ORG_A);
    fake.objects.set(key, BYTES);

    const anonymous = await download(fake.storage, variant, null);
    expect(anonymous.status).toBe(401);

    // Another workspace's variant reads as missing
    const outsider = await download(fake.storage, variant, { organizationIds: [ORG_B] });
    expect(outsider.status).toBe(404);
  });

  test("a member gets the file streamed", async () => {
    const fake = fakeStorage();
    const { variant, key } = await seedVariant(ORG_A);
    fake.objects.set(key, BYTES);

    const response = await download(fake.storage, variant, { organizationIds: [ORG_A] });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("model/stl");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="3DP-WALL-BEE.stl"',
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
  });

  test("a variant without a print file, or with print files disabled, is a 404", async () => {
    const fake = fakeStorage();
    const bare = await seedVariant(ORG_A, false);
    expect((await download(fake.storage, bare.variant, { organizationIds: [ORG_A] })).status).toBe(404);

    const { variant, key } = await seedVariant(ORG_A);
    fake.objects.set(key, BYTES);
    expect((await download(undefined, variant, { organizationIds: [ORG_A] })).status).toBe(404);
  });

  test("the route authenticates like GraphQL: no token is a 401", async () => {
    const { variant } = await seedVariant(ORG_A);
    const response = await createPrintFileDownloadRoute({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      getStorage: () => fakeStorage().storage,
    }).handle(new Request(`http://localhost/print-files/${variant}`));
    expect(response.status).toBe(401);
  });

  test("a deleted workspace's print files are deleted with it", async () => {
    const fake = fakeStorage();
    const { key } = await seedVariant(ORG_A);
    const kept = await seedVariant(ORG_B);
    fake.objects.set(key, BYTES);
    fake.objects.set(kept.key, BYTES);

    const secret = "test-idp-secret";
    const raw = JSON.stringify({
      eventType: "organization.deleted",
      organizationId: ORG_A,
      timestamp: new Date().toISOString(),
    });
    const response = await createIdpWebhook({
      // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
      db: ctx.db as any,
      webhookSecret: secret,
      getPrintFileStorage: () => fake.storage,
    }).handle(
      new Request("http://localhost/webhooks/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": createHmac("sha256", secret).update(raw).digest("hex"),
        },
        body: raw,
      }),
    );

    expect(response.status).toBe(200);
    expect(fake.deletedPrefixes).toEqual([`${ORG_A}/`]);
    expect([...fake.objects.keys()]).toEqual([kept.key]);
  });
});
