import { and, arrayContains, eq, inArray, isNull } from "drizzle-orm";

import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { listingTemplateTable } from "lib/db/schema/listingTemplate.table";
import { productTable } from "lib/db/schema/product.table";
import { productExternalLinkTable } from "lib/db/schema/productExternalLink.table";
import { productVariantTable } from "lib/db/schema/productVariant.table";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "lib/db/schema";
import type { SelectChannelConnection } from "lib/db/schema/channelConnection.table";
import type { SelectListingTemplate } from "lib/db/schema/listingTemplate.table";
import type { SelectProduct } from "lib/db/schema/product.table";
import type { SelectProductVariant } from "lib/db/schema/productVariant.table";
import type { LinkedProduct, ReconcilePlan } from "./reconcile";
import type { ChannelProvider } from "./types";

export type ChannelDb = NodePgDatabase<typeof schema>;

const now = () => new Date().toISOString();

/**
 * The listing templates `products` name, by id. Only the workspace's own: a
 * product naming another workspace's template finds none, so it is never
 * rendered with that workspace's copy
 */
const loadTemplates = async (
  db: ChannelDb,
  organizationId: string,
  products: SelectProduct[],
): Promise<Map<string, SelectListingTemplate>> => {
  const ids = [
    ...new Set(
      products.flatMap((product) =>
        product.listingTemplateId ? [product.listingTemplateId] : [],
      ),
    ),
  ];
  if (ids.length === 0) return new Map();

  const templates = await db
    .select()
    .from(listingTemplateTable)
    .where(
      and(
        eq(listingTemplateTable.organizationId, organizationId),
        inArray(listingTemplateTable.id, ids),
      ),
    );

  return new Map(templates.map((template) => [template.id, template]));
};

const templateOf = (
  templates: Map<string, SelectListingTemplate>,
  product: SelectProduct,
): SelectListingTemplate | null =>
  product.listingTemplateId
    ? (templates.get(product.listingTemplateId) ?? null)
    : null;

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
 * working once a new one is issued. The connection row is locked and re-read
 * first, so concurrent callers (a shipment and the order sync) refresh once
 * and the rest use the tokens it saved
 */
export const refreshConnection = (
  db: ChannelDb,
  provider: ChannelProvider,
  connection: SelectChannelConnection,
): Promise<SelectChannelConnection> =>
  db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(channelConnectionTable)
      .where(eq(channelConnectionTable.id, connection.id))
      .for("update");
    // A connection removed meanwhile keeps the caller's copy
    const current = locked ?? connection;

    const refreshed = await provider.refreshTokenIfNeeded(current);
    if (refreshed === current) return current;

    await tx
      .update(channelConnectionTable)
      .set({ credentials: refreshed.credentials, updatedAt: now() })
      .where(eq(channelConnectionTable.id, connection.id));

    return refreshed;
  });

/** Mark a connection synced */
export const markSynced = (db: ChannelDb, connectionId: string) =>
  db
    .update(channelConnectionTable)
    .set({ lastSyncedAt: now(), updatedAt: now() })
    .where(eq(channelConnectionTable.id, connectionId));

/**
 * The workspace's products linked to `provider`, with their variants and
 * listing templates, by channel listing id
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
  const templates = await loadTemplates(
    db,
    organizationId,
    rows.map((row) => row.product),
  );

  return new Map(
    rows.map(({ product, link }) => [
      link.externalId,
      {
        product,
        link,
        variants: variants
          .filter((variant) => variant.productId === product.id)
          .sort((a, b) => a.position - b.position),
        template: templateOf(templates, product),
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
 * listing there yet, with their variants and listing templates
 */
export const loadUnlinkedProducts = async (
  db: ChannelDb,
  organizationId: string,
  provider: string,
): Promise<
  Array<{
    product: SelectProduct;
    variants: SelectProductVariant[];
    template: SelectListingTemplate | null;
  }>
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
  const templates = await loadTemplates(
    db,
    organizationId,
    products.map(({ product }) => product),
  );

  return products.map(({ product }) => ({
    product,
    variants: variants
      .filter((variant) => variant.productId === product.id)
      .sort((a, b) => a.position - b.position),
    template: templateOf(templates, product),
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
