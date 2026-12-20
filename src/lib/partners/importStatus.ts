/**
 * How current a workspace's Etsy partner imports are. Etsy's API never says
 * which coupon code an order used, so the Orders export stays the only way
 * to credit partners; the synced orders only show that coupon orders came in
 * after the last import
 */

import { workspaceTimeZoneVia } from "lib/time/workspaceTimeZone";

/** Runs one statement and returns its rows */
type StatusQuery = (
  text: string,
  values: unknown[],
) => Promise<readonly Record<string, unknown>[]>;

export interface PartnerImportStatus {
  /** When Etsy orders were last imported into any program, null when never */
  lastImportAt: string | null;
  /** The latest sale date any imported export covered, null when never */
  lastImportedOrderOn: string | null;
  /**
   * Synced Etsy orders with a coupon discount, placed after that date in the
   * workspace's time zone (or ever, before the first import), not cancelled,
   * and not credited to a partner. Some may use shop-wide promotions rather
   * than partner codes
   */
  unimportedCouponOrders: number;
}

export const partnerImportStatus = async (
  query: StatusQuery,
  organizationId: string,
): Promise<PartnerImportStatus> => {
  const [last] = await query(
    `SELECT max(last_import_at) AS last_import_at,
            max(last_imported_order_on)::text AS last_on
       FROM partner_program
      WHERE organization_id = $1`,
    [organizationId],
  );
  const lastImportedOrderOn = (last?.last_on as string | null) ?? null;
  const lastImportAt = last?.last_import_at
    ? new Date(last.last_import_at as string | Date).toISOString()
    : null;

  const timeZone = await workspaceTimeZoneVia(query, organizationId);
  const [count] = await query(
    `SELECT count(*)::int AS n
       FROM channel_order o
      WHERE o.organization_id = $1
        AND o.provider = 'etsy'
        AND o.status <> 'cancelled'
        AND coalesce((o.metadata->>'discount')::numeric, 0) > 0
        AND ($2::date IS NULL OR (o.placed_at AT TIME ZONE $3::text)::date > $2::date)
        AND NOT EXISTS (
          SELECT 1 FROM conversion v
           WHERE v.organization_id = o.organization_id
             AND v.channel = 'etsy'
             AND v.external_order_id = o.external_id
        )`,
    [organizationId, lastImportedOrderOn, timeZone ?? "UTC"],
  );

  return {
    lastImportAt,
    lastImportedOrderOn,
    unimportedCouponOrders: Number(count?.n ?? 0),
  };
};
