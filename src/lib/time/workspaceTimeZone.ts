/**
 * A workspace's time zone (organization_settings.timezone), the zone its
 * recorded days are in. A workspace without one, or with no settings yet,
 * keeps UTC days. Read fresh on each use (one indexed lookup), so a change
 * applies at once; loops over workspaces read every zone in one statement
 */

import { sql } from "drizzle-orm";

import { isTimeZone, localDay } from "./localDay";

import type { SQL } from "drizzle-orm";

/** A Drizzle database or transaction */
type Executor = {
  execute: (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>;
};

/** Runs one parameterized statement and returns its rows */
export type RowsQuery = (
  text: string,
  values: unknown[],
) => Promise<readonly Record<string, unknown>[]>;

/** A stored zone, or null when unset or not one the runtime knows */
const zoneOf = (value: unknown): string | null =>
  isTimeZone(value) ? value : null;

/** A workspace's time zone, null when it has none (UTC) */
export const workspaceTimeZone = async (
  db: Executor,
  organizationId: string,
): Promise<string | null> => {
  const { rows } = await db.execute(
    sql`SELECT timezone FROM organization_settings WHERE organization_id = ${organizationId}`,
  );

  return zoneOf(rows[0]?.timezone);
};

/** A workspace's time zone through a plain query, null when it has none (UTC) */
export const workspaceTimeZoneVia = async (
  query: RowsQuery,
  organizationId: string,
): Promise<string | null> => {
  const [row] = await query(
    "SELECT timezone FROM organization_settings WHERE organization_id = $1",
    [organizationId],
  );

  return zoneOf(row?.timezone);
};

/** Many workspaces' time zones in one statement, by workspace id; absent ones are null */
export const workspaceTimeZones = async (
  db: Executor,
  organizationIds: string[],
): Promise<Map<string, string | null>> => {
  const ids = [...new Set(organizationIds)];
  const zones = new Map<string, string | null>(ids.map((id) => [id, null]));
  if (!ids.length) return zones;

  const { rows } = await db.execute(
    sql`SELECT organization_id, timezone FROM organization_settings
         WHERE organization_id IN ${ids}`,
  );
  for (const row of rows)
    zones.set(String(row.organization_id), zoneOf(row.timezone));

  return zones;
};

/** The workspace's calendar day (YYYY-MM-DD) at `at`, today when omitted */
export const workspaceDay = async (
  db: Executor,
  organizationId: string,
  at: Date = new Date(),
): Promise<string> => localDay(await workspaceTimeZone(db, organizationId), at);
