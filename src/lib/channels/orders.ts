import { and, eq, inArray, isNull, max, sql } from "drizzle-orm";

import { getProvider, orderProviderNames } from "lib/channels";
import { channelConnectionTable } from "lib/db/schema/channelConnection.table";
import { channelOrderTable } from "lib/db/schema/channelOrder.table";
import { channelOrderLineTable } from "lib/db/schema/channelOrderLine.table";
import { productVariantTable } from "lib/db/schema/productVariant.table";
import { events } from "lib/providers";
import { describeError } from "./errors";
import { loadConnections, refreshConnection } from "./store";

import type {
  ChannelOrderStatus,
  SelectChannelOrder,
} from "lib/db/schema/channelOrder.table";
import type { ChannelDb } from "./store";
import type { ChannelOrder } from "./types";

/** CloudEvent emitted once per newly pulled order */
export const ORDER_CREATED_EVENT = "mantle.order.created";

/** How far back the first sync of a connection looks */
const FIRST_SYNC_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/** Overlap with the newest stored order, for orders that land late */
const SYNC_OVERLAP_MS = 24 * 60 * 60 * 1000;

/** What the sync does (or, on a dry run, would do) with one channel order */
type OrderAction = {
  provider: string;
  externalId: string;
  status: ChannelOrderStatus;
  action: "insert" | "update" | "unchanged" | "skip";
  /** Why an order is skipped */
  reason?: string;
  lineCount: number;
  /** Line SKUs no single variant in the workspace holds */
  unresolvedSkus: string[];
};

export type OrderSyncResult = {
  actions: OrderAction[];
  /** Connections that could not be synced, with a printable reason */
  failures: Array<{ provider: string; error: string; cause: unknown }>;
};

const now = () => new Date().toISOString();

/**
 * Where a connection's next pull starts: a day before its newest stored
 * order, or 30 days back on the first run
 */
const syncSince = async (
  db: ChannelDb,
  organizationId: string,
  provider: string,
): Promise<Date> => {
  const [row] = await db
    .select({ latest: max(channelOrderTable.placedAt) })
    .from(channelOrderTable)
    .where(
      and(
        eq(channelOrderTable.organizationId, organizationId),
        eq(channelOrderTable.provider, provider),
      ),
    );

  return row?.latest
    ? new Date(new Date(row.latest).getTime() - SYNC_OVERLAP_MS)
    : new Date(Date.now() - FIRST_SYNC_LOOKBACK_MS);
};

/**
 * Variant id for each SKU exactly one variant in the workspace holds. A SKU
 * several variants share is left unresolved rather than guessed
 */
export const resolveVariants = async (
  db: ChannelDb,
  organizationId: string,
  skus: string[],
): Promise<Map<string, string>> => {
  const unique = [...new Set(skus)];
  if (unique.length === 0) return new Map();

  const rows = await db
    .select({ id: productVariantTable.id, sku: productVariantTable.sku })
    .from(productVariantTable)
    .where(
      and(
        eq(productVariantTable.organizationId, organizationId),
        inArray(productVariantTable.sku, unique),
      ),
    );

  const bySku = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.sku) continue;
    bySku.set(row.sku, [...(bySku.get(row.sku) ?? []), row.id]);
  }

  return new Map(
    [...bySku].flatMap(([sku, ids]) =>
      ids.length === 1 ? [[sku, ids[0]!] as const] : [],
    ),
  );
};

/**
 * The status an order moves to. It never returns to `paid` and never leaves
 * `cancelled`: a channel lagging behind a shipment recorded here does not
 * undo it
 */
const nextStatus = (
  current: ChannelOrderStatus,
  incoming: ChannelOrderStatus,
): ChannelOrderStatus => {
  if (current === "cancelled" || incoming === current) return current;
  if (incoming === "cancelled") return "cancelled";
  return incoming === "shipped" ? "shipped" : current;
};

/** Fields of a stored order the channel's copy changes, if any */
const orderChanges = (
  stored: SelectChannelOrder,
  order: ChannelOrder,
): Partial<SelectChannelOrder> => {
  const changes: Partial<SelectChannelOrder> = {};

  const status = nextStatus(stored.status, order.status);
  if (status !== stored.status) changes.status = status;

  // Tracking recorded here (markOrderShipped) wins over the channel's copy
  if (!stored.trackingNumber && order.trackingNumber) {
    changes.trackingNumber = order.trackingNumber;
    changes.carrier = order.carrier;
  }
  // Every number on the channel counts as sent, a split shipment's too
  const unsent = order.trackingNumbers.filter(
    (number) => !stored.shippedTrackingNumbers.includes(number),
  );
  if (unsent.length > 0) {
    changes.shippedTrackingNumbers = [
      ...stored.shippedTrackingNumbers,
      ...unsent,
    ];
  }
  if (!stored.shippedAt && order.shippedAt && status === "shipped") {
    changes.shippedAt = order.shippedAt.toISOString();
  }
  // The channel's own fields (its raw status after a refund, a coupon's
  // amount) follow the channel; keys only Mantle wrote are kept
  const stale = Object.entries(order.metadata).some(
    ([key, value]) =>
      JSON.stringify(stored.metadata[key]) !== JSON.stringify(value),
  );
  if (stale) changes.metadata = { ...stored.metadata, ...order.metadata };

  return changes;
};

/**
 * The channel's tracking as column writes. Every shipment's number joins the
 * ones already sent (so sending one again is a no-op), keeping their order and
 * any added meanwhile. The displayed tracking is filled only when there is
 * none, so it never regresses to an older number or overwrites tracking a
 * concurrent `markOrderShipped` recorded. The shipping claim is left alone
 */
const channelTracking = (order: ChannelOrder) => ({
  ...(order.trackingNumber
    ? {
        trackingNumber: sql`coalesce(${channelOrderTable.trackingNumber}, ${order.trackingNumber}::text)`,
        carrier: sql`case when ${channelOrderTable.trackingNumber} is null then ${order.carrier}::text else ${channelOrderTable.carrier} end`,
      }
    : {}),
  ...(order.trackingNumbers.length > 0
    ? {
        shippedTrackingNumbers: sql`${channelOrderTable.shippedTrackingNumbers} || array(select number from unnest(array[${sql.join(
          order.trackingNumbers.map((number) => sql`${number}::text`),
          sql`, `,
        )}]) with ordinality as channel(number, position) where number <> all(${channelOrderTable.shippedTrackingNumbers}) order by position)`,
      }
    : {}),
});

const lineValues = (
  channelOrderId: string,
  order: ChannelOrder,
  variants: Map<string, string>,
) =>
  order.lines.map((line) => ({
    channelOrderId,
    externalId: line.externalId,
    sku: line.sku,
    productVariantId: line.sku ? (variants.get(line.sku) ?? null) : null,
    quantity: line.quantity,
    unitPrice: line.unitPrice.toFixed(2),
    title: line.title,
  }));

/** Publish `mantle.order.created`; emission never fails the sync */
export const emitOrderCreated = (data: {
  id: string;
  organizationId: string;
  /** Null for an order entered by hand (`manual`) */
  connectionId: string | null;
  provider: string;
  externalId: string;
  placedAt: string;
}) => {
  void events
    .emit({ type: ORDER_CREATED_EVENT, data, subject: data.id })
    .catch(() => {});
};

/**
 * Insert a new order with its lines in one transaction. Returns the new id,
 * or null when another sync inserted it first
 */
const insertOrder = (
  db: ChannelDb,
  organizationId: string,
  connectionId: string,
  provider: string,
  order: ChannelOrder,
  variants: Map<string, string>,
): Promise<string | null> =>
  db.transaction(async (tx) => {
    const [created] = await tx
      .insert(channelOrderTable)
      .values({
        organizationId,
        connectionId,
        provider,
        externalId: order.externalId,
        status: order.status,
        shippingAddress: order.shippingAddress,
        placedAt: order.placedAt.toISOString(),
        shippedAt: order.shippedAt?.toISOString() ?? null,
        carrier: order.carrier,
        trackingNumber: order.trackingNumber,
        shippedTrackingNumbers: order.trackingNumbers,
        metadata: order.metadata,
      })
      .onConflictDoNothing({
        target: [channelOrderTable.provider, channelOrderTable.externalId],
      })
      .returning({ id: channelOrderTable.id });
    if (!created) return null;

    if (order.lines.length > 0) {
      await tx
        .insert(channelOrderLineTable)
        .values(lineValues(created.id, order, variants))
        .onConflictDoNothing();
    }

    return created.id;
  });

/**
 * Bring a stored order up to date: status and shipping fields, lines the
 * channel added, and variants for lines whose SKU now resolves. Returns
 * whether anything changed (and `updated_at` moved)
 */
const updateOrder = (
  db: ChannelDb,
  stored: SelectChannelOrder,
  order: ChannelOrder,
  variants: Map<string, string>,
): Promise<boolean> =>
  db.transaction(async (tx) => {
    const changes = orderChanges(stored, order);
    let isChanged = Object.keys(changes).length > 0;

    if (order.lines.length > 0) {
      const added = await tx
        .insert(channelOrderLineTable)
        .values(lineValues(stored.id, order, variants))
        .onConflictDoNothing()
        .returning({ id: channelOrderLineTable.id });
      if (added.length > 0) isChanged = true;
    }

    const skus = new Set(order.lines.flatMap((line) => line.sku ?? []));
    for (const sku of skus) {
      const variantId = variants.get(sku);
      if (!variantId) continue;
      const resolved = await tx
        .update(channelOrderLineTable)
        .set({ productVariantId: variantId })
        .where(
          and(
            eq(channelOrderLineTable.channelOrderId, stored.id),
            eq(channelOrderLineTable.sku, sku),
            isNull(channelOrderLineTable.productVariantId),
          ),
        )
        .returning({ id: channelOrderLineTable.id });
      if (resolved.length > 0) isChanged = true;
    }

    if (isChanged) {
      // Tracking is written from the channel's copy by expressions that
      // respect concurrent writes, not from `changes`
      const {
        trackingNumber: _trackingNumber,
        carrier: _carrier,
        shippedTrackingNumbers: _shippedTrackingNumbers,
        ...rest
      } = changes;
      await tx
        .update(channelOrderTable)
        .set({ ...rest, ...channelTracking(order), updatedAt: now() })
        .where(eq(channelOrderTable.id, stored.id));
    }

    return isChanged;
  });

/**
 * Pull a workspace's recent paid orders from every connected channel that has
 * orders, and store them idempotently: an order is keyed by its channel id, a
 * line by its order and channel line id, so pulling the same orders again
 * inserts nothing. Each line's variant is resolved by exact SKU within the
 * workspace. `mantle.order.created` is emitted only for orders this call
 * inserted. An order first seen already cancelled is not stored.
 *
 * With `apply: false` (a dry run) nothing is written, except refreshed OAuth
 * tokens, which must be saved once issued. Shipping addresses and buyer names
 * are never logged
 */
export const syncOrders = async (
  db: ChannelDb,
  organizationId: string,
  { apply = true }: { apply?: boolean } = {},
): Promise<OrderSyncResult> => {
  const result: OrderSyncResult = { actions: [], failures: [] };
  const connections = (await loadConnections(db, organizationId)).filter(
    (connection) => !!getProvider(connection.provider)?.listOrders,
  );

  for (const stored of connections) {
    const provider = getProvider(stored.provider)!;

    try {
      const connection = await refreshConnection(db, provider, stored);
      const since = await syncSince(db, organizationId, provider.name);
      const orders = await provider.listOrders!(connection, since);

      const variants = await resolveVariants(
        db,
        organizationId,
        orders.flatMap((order) =>
          order.lines.flatMap((line) => (line.sku ? [line.sku] : [])),
        ),
      );
      const existing =
        orders.length > 0
          ? await db
              .select()
              .from(channelOrderTable)
              .where(
                and(
                  eq(channelOrderTable.provider, provider.name),
                  inArray(
                    channelOrderTable.externalId,
                    orders.map((order) => order.externalId),
                  ),
                ),
              )
          : [];
      const byExternalId = new Map(
        existing.map((row) => [row.externalId, row]),
      );

      for (const order of orders) {
        const action: OrderAction = {
          provider: provider.name,
          externalId: order.externalId,
          status: order.status,
          action: "unchanged",
          lineCount: order.lines.length,
          unresolvedSkus: order.lines.flatMap((line) =>
            line.sku && !variants.has(line.sku) ? [line.sku] : [],
          ),
        };
        result.actions.push(action);

        const current = byExternalId.get(order.externalId);

        if (current && current.organizationId !== organizationId) {
          action.action = "skip";
          action.reason = "stored in another workspace";
          continue;
        }

        if (!current) {
          if (order.status === "cancelled") {
            action.action = "skip";
            action.reason = "cancelled before it was pulled";
            continue;
          }
          action.action = "insert";
          if (!apply) continue;

          const id = await insertOrder(
            db,
            organizationId,
            connection.id,
            provider.name,
            order,
            variants,
          );
          if (id === null) {
            action.action = "unchanged";
            continue;
          }
          emitOrderCreated({
            id,
            organizationId,
            connectionId: connection.id,
            provider: provider.name,
            externalId: order.externalId,
            placedAt: order.placedAt.toISOString(),
          });
          continue;
        }

        action.status = nextStatus(current.status, order.status);
        if (!apply) {
          if (Object.keys(orderChanges(current, order)).length > 0) {
            action.action = "update";
          }
          continue;
        }
        if (await updateOrder(db, current, order, variants)) {
          action.action = "update";
        }
      }
    } catch (err) {
      result.failures.push({
        provider: stored.provider,
        error: describeError(err),
        cause: err,
      });
    }
  }

  return result;
};

/** Workspaces with an active connection to a channel that has orders */
export const workspacesWithOrderChannels = async (
  db: ChannelDb,
): Promise<string[]> => {
  const names = orderProviderNames();
  if (names.length === 0) return [];

  const rows = await db
    .selectDistinct({ organizationId: channelConnectionTable.organizationId })
    .from(channelConnectionTable)
    .where(
      and(
        eq(channelConnectionTable.status, "active"),
        inArray(channelConnectionTable.provider, names),
      ),
    );

  return rows.map((row) => row.organizationId);
};
