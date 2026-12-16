/**
 * Workspace modules: which of Mantle's modules (lib/modules/registry) a
 * workspace has on, and whether its plan offers them.
 *
 * Core modules are always on. An optional module is on when its id is in the
 * workspace's `organization_settings.enabled_modules`, written only by
 * `setModule` (through setWorkspaceModule). Turning a module off refuses new
 * writes to it and keeps its data; reads stay open, so nothing a workspace
 * already has is hidden or locked. A plan that stops offering a module does
 * not turn it off: the module's own plan limits refuse what the plan no
 * longer includes
 */

import { sql } from "drizzle-orm";
import { GraphQLError } from "graphql";

import { resolveLimits } from "lib/entitlements";
import { MODULES, moduleById } from "lib/modules/registry";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "lib/db/schema";
import type { ModuleManifest } from "lib/modules/registry";

/** What the module helpers need of a database: the pool, or a transaction */
export type ModuleDb = Pick<NodePgDatabase<typeof schema>, "execute">;

/** Why a module cannot be turned on */
type UnavailableReason = "plan" | "dependency";

export interface ModuleStatus {
  id: string;
  label: string;
  mode: ModuleManifest["mode"];
  enabled: boolean;
  available: boolean;
  unavailableReason: UnavailableReason | null;
}

/** A refused module change, with the GraphQL error code it surfaces as */
export class ModuleChangeError extends Error {
  readonly code: string;
  /** The plan limit behind a PLAN_LIMIT_REACHED refusal */
  readonly limit: string | undefined;

  constructor(message: string, code: string, limit?: string) {
    super(message);
    this.name = "ModuleChangeError";
    this.code = code;
    this.limit = limit;
  }
}

/** Optional module ids the workspace switched on, as stored */
const storedModules = async (
  db: ModuleDb,
  organizationId: string,
): Promise<string[]> => {
  const { rows } = await db.execute(
    sql`select enabled_modules from organization_settings where organization_id = ${organizationId}`,
  );
  const stored = rows[0]?.enabled_modules;

  return Array.isArray(stored) ? (stored as string[]) : [];
};

const isOn = (manifest: ModuleManifest, stored: readonly string[]) =>
  manifest.mode === "core" || stored.includes(manifest.id);

/** Every module that is on in the workspace: the core ones and the optional ones it switched on */
export const enabledModules = async (
  db: ModuleDb,
  organizationId: string,
): Promise<string[]> => {
  const stored = await storedModules(db, organizationId);

  return MODULES.filter((m) => isOn(m, stored)).map((m) => m.id);
};

/**
 * Every registered module with whether it is on and whether the workspace can
 * turn it on: its plan must offer it (its entitlement is not 0; with billing
 * unconfigured every module is offered) and its dependencies must be on
 */
export const moduleStatus = async (
  db: ModuleDb,
  organizationId: string,
): Promise<ModuleStatus[]> => {
  const [stored, { limits }] = await Promise.all([
    storedModules(db, organizationId),
    resolveLimits(organizationId),
  ]);
  const manifests: readonly ModuleManifest[] = MODULES;

  return manifests.map((m) => {
    const planAllows = !m.entitlementKey || limits[m.entitlementKey] !== 0;
    const depsOn = m.dependsOn.every((dep) => {
      const manifest = moduleById(dep);
      return !!manifest && isOn(manifest, stored);
    });
    const unavailableReason: UnavailableReason | null = !planAllows
      ? "plan"
      : !depsOn
        ? "dependency"
        : null;

    return {
      id: m.id,
      label: m.label,
      mode: m.mode,
      enabled: isOn(m, stored),
      available: unavailableReason === null,
      unavailableReason,
    };
  });
};

/**
 * Throw unless module `id` is on in the workspace. Core modules always pass.
 * Custom mutations that write a module's data call this; generated CRUD on a
 * module's tables goes through ModuleGatePlugin
 */
export const assertModuleEnabled = async (
  db: ModuleDb,
  organizationId: string,
  id: string,
): Promise<void> => {
  const manifest = moduleById(id);
  if (!manifest) throw new Error(`Unknown module: ${id}`);
  if (manifest.mode === "core") return;

  if (!(await storedModules(db, organizationId)).includes(id)) {
    throw new GraphQLError(
      `${manifest.label} is turned off for this workspace. An owner or admin can turn it on in Settings`,
      { extensions: { code: "MODULE_DISABLED" } },
    );
  }
};

/**
 * Turn an optional module on or off for a workspace, creating its settings
 * row when it has none. Turning on needs the plan to offer the module and
 * every module it depends on to be on; turning off needs no module that is on
 * to depend on it. Turning off keeps the module's data. Repeating a change
 * changes nothing. The caller checks the caller's role
 */
export const setModule = async (
  db: ModuleDb,
  organizationId: string,
  id: string,
  enabled: boolean,
): Promise<ModuleStatus> => {
  const manifest = moduleById(id);
  if (!manifest) throw new ModuleChangeError("No such module", "NOT_FOUND");
  if (manifest.mode === "core")
    throw new ModuleChangeError(
      `${manifest.label} is always on`,
      "MODULE_ALWAYS_ON",
    );

  const before = await moduleStatus(db, organizationId);
  const on = new Set(before.filter((m) => m.enabled).map((m) => m.id));
  const label = (moduleId: string) => moduleById(moduleId)?.label ?? moduleId;

  if (enabled) {
    const status = before.find((m) => m.id === id);
    if (status?.unavailableReason === "plan")
      throw new ModuleChangeError(
        `${manifest.label} is not included in your plan. Upgrade to a paid plan to turn it on`,
        "PLAN_LIMIT_REACHED",
        manifest.entitlementKey,
      );
    const missing = manifest.dependsOn.filter((dep) => !on.has(dep));
    if (missing.length)
      throw new ModuleChangeError(
        `Turn on ${missing.map(label).join(" and ")} before ${manifest.label}`,
        "MODULE_DEPENDENCY",
      );
  } else {
    const dependents = MODULES.filter(
      (m) => on.has(m.id) && (m.dependsOn as readonly string[]).includes(id),
    );
    if (dependents.length)
      throw new ModuleChangeError(
        `Turn off ${dependents.map((m) => m.label).join(" and ")} before ${manifest.label}`,
        "MODULE_DEPENDENCY",
      );
  }

  await db.execute(
    enabled
      ? sql`insert into organization_settings (organization_id, enabled_modules)
            values (${organizationId}, array[${id}]::text[])
            on conflict (organization_id) do update
              set enabled_modules = case
                    when ${id} = any(organization_settings.enabled_modules)
                      then organization_settings.enabled_modules
                    else array_append(organization_settings.enabled_modules, ${id})
                  end,
                  updated_at = now()`
      : sql`update organization_settings
              set enabled_modules = array_remove(enabled_modules, ${id}),
                  updated_at = now()
            where organization_id = ${organizationId}
              and ${id} = any(enabled_modules)`,
  );

  const after = await moduleStatus(db, organizationId);
  const status = after.find((m) => m.id === id);
  if (!status) throw new Error(`Module ${id} has no status`);

  return status;
};
