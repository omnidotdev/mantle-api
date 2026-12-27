import { describe, expect, test } from "bun:test";

import { TABLE_OWNERSHIP } from "lib/graphql/plugins/authorization/OrgMutationGuard.plugin";
import { MODULES, moduleById, moduleOfTable } from "lib/modules/registry";

describe("module registry", () => {
  test("every module id is unique", () => {
    const ids = MODULES.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every module table is a guarded generated-CRUD table", () => {
    for (const m of MODULES)
      for (const table of m.tables)
        expect(Object.keys(TABLE_OWNERSHIP)).toContain(table);
  });

  test("no table belongs to two modules", () => {
    const tables = MODULES.flatMap((m) => [...m.tables]);
    expect(new Set(tables).size).toBe(tables.length);
  });

  test("every dependency is a registered module", () => {
    const ids = new Set<string>(MODULES.map((m) => m.id));
    for (const m of MODULES)
      for (const dep of m.dependsOn) expect(ids.has(dep)).toBe(true);
  });

  test("partners is optional, depends on people and is unlocked by the plan", () => {
    const partners = moduleById("partners");
    expect(partners?.mode).toBe("optional");
    expect(partners?.dependsOn).toEqual(["people"]);
    expect(partners?.entitlementKey).toBe("max_partner_programs");
  });

  test("the existing modules are core", () => {
    for (const id of ["people", "invoices", "quotes", "inventory", "campaigns"])
      expect(moduleById(id)?.mode).toBe("core");
  });

  test("a table outside every module has no module", () => {
    expect(moduleOfTable("person")).toBeUndefined();
  });

  test("an unknown id is no module", () => {
    expect(moduleById("nope")).toBeUndefined();
  });
});
