/**
 * @file Read and write the catalog for `bun import:products` (see plan.ts).
 */

import { and, eq, inArray } from "drizzle-orm";

import {
  listingTemplateTable,
  productTable,
  productVariantTable,
} from "lib/db/schema";

import type { ChannelDb } from "lib/channels/store";
import type {
  ExistingProduct,
  PlannerTemplate,
  ProductImportPlan,
} from "./plan";

const now = () => new Date().toISOString();

/** The workspace's products with these SKUs (and their variants) and its listing templates */
export const loadImportState = async (
  db: ChannelDb,
  organizationId: string,
  skus: string[],
): Promise<{
  existing: Map<string, ExistingProduct>;
  templates: PlannerTemplate[];
}> => {
  const templates = await db
    .select()
    .from(listingTemplateTable)
    .where(eq(listingTemplateTable.organizationId, organizationId));

  const existing = new Map<string, ExistingProduct>();
  if (skus.length === 0) return { existing, templates };

  const products = await db
    .select()
    .from(productTable)
    .where(
      and(
        eq(productTable.organizationId, organizationId),
        inArray(productTable.sku, skus),
      ),
    );

  const variants =
    products.length > 0
      ? await db
          .select()
          .from(productVariantTable)
          .where(
            and(
              eq(productVariantTable.organizationId, organizationId),
              inArray(
                productVariantTable.productId,
                products.map((product) => product.id),
              ),
            ),
          )
      : [];

  for (const product of products) {
    if (!product.sku) continue;
    existing.set(product.sku, {
      product,
      variants: variants.filter((variant) => variant.productId === product.id),
    });
  }

  return { existing, templates };
};

/**
 * Write a whole import in one transaction, so a failure leaves the catalog as
 * it was. Throws without writing anything when any product has errors
 */
export const applyProductImport = async (
  db: ChannelDb,
  organizationId: string,
  plans: ProductImportPlan[],
): Promise<void> => {
  const failed = plans.filter((plan) => plan.errors.length > 0);
  if (failed.length > 0) {
    throw new Error(
      `The import has errors (${failed.map((plan) => plan.sku).join(", ")}); nothing was written`,
    );
  }

  await db.transaction(async (tx) => {
    for (const plan of plans) {
      if (plan.action === "unchanged") continue;

      let productId = plan.productId;
      if (productId === null) {
        const [created] = await tx
          .insert(productTable)
          .values({
            ...plan.values,
            organizationId,
            name: plan.name,
            sku: plan.sku,
          })
          .returning({ id: productTable.id });
        productId = created!.id;
      } else if (plan.changes.length > 0) {
        await tx
          .update(productTable)
          .set({ ...plan.values, updatedAt: now() })
          .where(
            and(
              eq(productTable.id, productId),
              eq(productTable.organizationId, organizationId),
            ),
          );
      }

      for (const variant of plan.variants) {
        if (variant.kind === "create") {
          await tx
            .insert(productVariantTable)
            .values({ ...variant.values, organizationId, productId });
        } else if (variant.kind === "update") {
          await tx
            .update(productVariantTable)
            .set({ ...variant.values, updatedAt: now() })
            .where(
              and(
                eq(productVariantTable.id, variant.id),
                eq(productVariantTable.organizationId, organizationId),
              ),
            );
        }
      }
    }
  });
};
