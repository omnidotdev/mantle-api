import type { LimitKey } from "lib/entitlements";

/**
 * Mantle's modules. `core` modules are always on (today's People, Invoices,
 * Quotes & Contracts, Inventory, Campaigns); `optional` modules start off and
 * each workspace switches them on (`organization_settings.enabled_modules`).
 * A core module becomes optional later by changing its mode here and
 * appending its id to every existing workspace's enabled_modules in a
 * migration
 */
export interface ModuleManifest {
  id: string;
  label: string;
  mode: "core" | "optional";
  /** Tables only this module writes; their mutations are refused while it is off */
  tables: readonly string[];
  /** Plan limit that unlocks the module: available unless it is 0 */
  entitlementKey?: LimitKey;
  dependsOn: readonly string[];
}

export const MODULES = [
  { id: "people", label: "People", mode: "core", tables: [], dependsOn: [] },
  {
    id: "invoices",
    label: "Invoices",
    mode: "core",
    tables: [],
    dependsOn: [],
  },
  {
    id: "quotes",
    label: "Quotes & Contracts",
    mode: "core",
    tables: [],
    dependsOn: [],
  },
  {
    id: "inventory",
    label: "Inventory",
    mode: "core",
    tables: [],
    dependsOn: [],
  },
  {
    id: "campaigns",
    label: "Campaigns",
    mode: "core",
    tables: [],
    dependsOn: [],
  },
  {
    id: "partners",
    label: "Partners",
    mode: "optional",
    tables: [
      "partner_program",
      "commission_rule",
      "partner",
      "partner_application",
      "partner_code_request",
      "partner_non_cash_item",
      "partner_product_pick",
      "referral_code",
      "referral",
      "conversion",
      "commission",
      "payout",
    ],
    entitlementKey: "max_partner_programs",
    dependsOn: ["people"],
  },
] as const satisfies readonly ModuleManifest[];

const manifests: readonly ModuleManifest[] = MODULES;

export const moduleById = (id: string): ModuleManifest | undefined =>
  manifests.find((m) => m.id === id);

export const moduleOfTable = (table: string): ModuleManifest | undefined =>
  manifests.find((m) => m.tables.includes(table));
