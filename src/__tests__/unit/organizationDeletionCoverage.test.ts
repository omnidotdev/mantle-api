import { describe, expect, it } from "bun:test";

import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";

import * as schema from "lib/db/schema";
import { ORGANIZATION_DELETION_STEPS } from "lib/idp/deleteOrganizationData";

// Keyed by workspace and event with no `id`, so deleted on its own after the steps
const DELETED_SEPARATELY = new Set(["event_receipt"]);

const tables = (Object.values(schema) as unknown[])
  .filter((value): value is PgTable => is(value, PgTable))
  .map((table) => getTableConfig(table));

const deletedTables = new Set(
  ORGANIZATION_DELETION_STEPS.map(([, table]) => getTableConfig(table).name),
);

const hasOrganizationId = (config: (typeof tables)[number]) =>
  config.columns.some((column) => column.name === "organization_id");

describe("deleteOrganizationData coverage", () => {
  it("finds the schema's tables", () => {
    expect(tables.length).toBeGreaterThan(30);
  });

  it("deletes every table keyed by organization_id", () => {
    const missing = tables
      .filter(hasOrganizationId)
      .map((config) => config.name)
      .filter((name) => !deletedTables.has(name) && !DELETED_SEPARATELY.has(name));

    expect(missing).toEqual([]);
  });

  it("reaches every other table by a cascade from a deleted table", () => {
    const stranded = tables
      .filter((config) => !hasOrganizationId(config))
      .filter(
        (config) =>
          !config.foreignKeys.some((foreignKey) => {
            const reference = foreignKey.reference();
            return (
              foreignKey.onDelete === "cascade" &&
              reference.columns.every((column) => column.notNull) &&
              deletedTables.has(getTableConfig(reference.foreignTable).name)
            );
          }),
      )
      .map((config) => config.name);

    expect(stranded).toEqual([]);
  });

  it("deletes each table once", () => {
    expect(deletedTables.size).toBe(ORGANIZATION_DELETION_STEPS.length);
  });
});
