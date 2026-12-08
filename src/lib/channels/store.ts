import { and, arrayContains, eq, inArray, isNull } from "drizzle-orm";

import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { productTable } from "lib/db/schema/product.table";
import { productExternalLinkTable } from "lib/db/schema/productExternalLink.table";
import { productVariantTable } from "lib/db/schema/productVariant.table";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "lib/db/schema";
import type { SelectChannelConnection } from "lib/db/schema/channelConnection.table";
import type { SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductVariant } from "lib/db/schema/productVariant.table";
import type { LinkedProduct, ReconcilePlan } from "./reconcile";
import type { ChannelProvider } from "./types";

export type ChannelDb = NodePgDatabase<typeof schema>;

const now = () => new Date().toISOString();

/** The workspace's active connections, optionally for one provider */
export const loadConnections = (
  db: ChannelDb,
  organizationId: string,
  provider?: string,
): Promise<SelectChannelConnection[]> =>
  db
    .select()
    .from(channelConnectionTable)
    .where(
      and(
        eq(channelConnectionTable.organizationId, organizationId),
        eq(channelConnectionTable.status, "active"),
        provider ? eq(channelConnectionTable.provider, provider) : undefined,
      ),
    );

/**
 * Refresh the connection's OAuth tokens when they are close to expiry and
 * save the new ones. Saved even on a dry run: the old refresh token may stop
 * working once a new one is issued
 */
export const refreshConnection = async (
  db: ChannelDb,
  provider: ChannelProvider,
  connection: SelectChannelConnection,
): Promise<SelectChannelConnection> => {
  const refreshed = await provider.refreshTokenIfNeeded(connection);
  if (refreshed === connection) return connection;

  await db
    .update(channelConnectionTable)
    .set({ credentials: refreshed.credentials, updatedAt: now() })
    .where(eq(channelConnectionTable.id, connection.id));

  return refreshed;
};

/** Mark a connection synced */
export const markSynced = (db: ChannelDb, connectionId: string) =>
  db
    .update(channelConnectionTable)
    .set({ lastSyncedAt: now(), updatedAt: now() })
    .where(eq(channelConnectionTable.id, connectionId));

/**
 * The workspace's products linked to `provider`, with their variants, by
 * channel listing id
 */
export const loadLinkedProducts = async (
  db: ChannelDb,
  organizationId: string,
  provider: string,
): Promise<Map<string, LinkedProduct>> => {
  const rows = await db
    .select({ product: productTable, link: productExternalLinkTable })
    .from(productTable)
    .innerJoin(
      productExternalLinkTable,
      eq(productTable.id, productExternalLinkTable.productId),
    )
    .where(
      and(
        eq(productTable.organizationId, organizationId),
        eq(productExternalLinkTable.provider, provider),
      ),
    );

  const productIds = rows.map((row) => row.product.id);
  const variants =
    productIds.length > 0
      ? await db
          .select()
          .from(productVariantTable)
          .where(inArray(productVariantTable.productId, productIds))
      : [];

  return new Map(
    rows.map(({ product, link }) => [
      link.externalId,
      {
        product,
        link,
        variants: variants
          .filter((variant) => variant.productId === product.id)
          .sort((a, b) => a.position - b.position),
      },
    ]),
  );
};

/** Channel listing ids among `externalIds` already linked in another workspace */
export const loadForeignLinks = async (
  db: ChannelDb,
  organizationId: string,
  provider: string,
  externalIds: string[],
): Promise<Set<string>> => {
  if (externalIds.length === 0) return new Set();

  const rows = await db
    .select({
      externalId: productExternalLinkTable.externalId,
      organizationId: productTable.organizationId,
    })
    .from(productExternalLinkTable)
    .innerJoin(
      productTable,
      eq(productTable.id, productExternalLinkTable.productId),
    )
    .where(
      and(
        eq(productExternalLinkTable.provider, provider),
        inArray(productExternalLinkTable.externalId, externalIds),
      ),
    );

  return new Set(
    rows
      .filter((row) => row.organizationId !== organizationId)
      .map((row) => row.externalId),
  );
};

/** Product id holding each SKU in the workspace */
export const loadSkuOwners = async (
  db: ChannelDb,
  organizationId: string,
): Promise<Map<string, string>> => {
  const rows = await db
    .select({ id: productTable.id, sku: productTable.sku })
    .from(productTable)
    .where(eq(productTable.organizationId, organizationId));

  return new Map(
    rows.flatMap((row) => (row.sku ? [[row.sku, row.id] as const] : [])),
  );
};

/**
 * Active products flagged for `provider` (in `channels`) that have no
 * listing there yet
 */
export const loadUnlinkedProducts = async (
  db: ChannelDb,
  organizationId: string,
  provider: string,
): Promise<
  Array<{ product: SelectProduct; variants: SelectProductVariant[] }>
> => {
  const products = await db
    .select({ product: productTable })
    .from(productTable)
    .leftJoin(
      productExternalLinkTable,
      and(
        eq(productTable.id, productExternalLinkTable.productId),
        eq(productExternalLinkTable.provider, provider),
      ),
    )
    .where(
      and(
        eq(productTable.organizationId, organizationId),
        eq(productTable.isActive, true),
        arrayContains(productTable.channels, [provider]),
        isNull(productExternalLinkTable.id),
      ),
    );

  const ids = products.map(({ product }) => product.id);
  const variants =
    ids.length > 0
      ? await db
          .select()
          .from(productVariantTable)
          .where(inArray(productVariantTable.productId, ids))
      : [];

  return products.map(({ product }) => ({
    product,
    variants: variants
      .filter((variant) => variant.productId === product.id)
      .sort((a, b) => a.position - b.position),
  }));
};

/** Link a product to a newly created channel listing */
export const insertLink = (
  db: ChannelDb,
  productId: string,
  provider: string,
  externalId: string,
  metadata: Record<string, unknown>,
) =>
  db
    .insert(productExternalLinkTable)
    .values({ productId, provider, externalId, metadata });

/**
 * Write a reconcile plan in one transaction: the product, its link and its
 * variants. Orphaned variants are left as they are
 */
export const applyReconcilePlan = (
  db: ChannelDb,
  organizationId: string,
  provider: string,
  plan: ReconcilePlan,
): Promise<string> =>
  db.transaction(async (tx) => {
    let productId = plan.productId;

    if (productId === null) {
      const [created] = await tx
        .insert(productTable)
        .values({
          ...plan.product,
          organizationId,
          name: plan.product.name ?? plan.title,
        })
        .returning({ id: productTable.id });
      productId = created!.id;

      await tx.insert(productExternalLinkTable).values({
        productId,
        provider,
        externalId: plan.externalId,
        metadata: plan.linkMetadata,
      });
    } else {
      if (plan.productChanges.length > 0) {
        await tx
          .update(productTable)
          .set({ ...plan.product, updatedAt: now() })
          .where(eq(productTable.id, productId));
      }
      if (plan.linkChanges.length > 0) {
        await tx
          .update(productExternalLinkTable)
          .set({ metadata: plan.linkMetadata, updatedAt: now() })
          .where(
            and(
              eq(productExternalLinkTable.productId, productId),
              eq(productExternalLinkTable.provider, provider),
            ),
          );
      }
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
          .where(eq(productVariantTable.id, variant.id));
      }
    }

    return productId;
  });
