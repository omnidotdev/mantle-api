import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import {
  TABLE_OWNERSHIP,
  orgOfRow,
} from "lib/graphql/plugins/authorization/OrgMutationGuard.plugin";
import { assertModuleEnabled } from "lib/modules";
import { moduleOfTable } from "lib/modules/registry";

import type { Db } from "lib/graphql/plugins/authorization/OrgMutationGuard.plugin";
import type { ModuleDb } from "lib/modules";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * The workspace a generated write lands in: a create's own organizationId
 * (or its parent row's), else the existing row's. Null when it cannot be
 * resolved, which OrgMutationGuardPlugin refuses or the mutation reports as
 * not found
 */
const targetWorkspace = async (
  db: Db,
  table: string,
  op: "create" | "update" | "delete",
  input: Record<string, unknown> | null | undefined,
): Promise<string | null> => {
  if (!input) return null;

  if (op !== "create")
    return typeof input.rowId === "string"
      ? orgOfRow(db, table, input.rowId)
      : null;

  const recordKey = Object.keys(input).find((k) => k !== "clientMutationId");
  const values = (recordKey ? input[recordKey] : undefined) as
    | Record<string, unknown>
    | undefined;
  const ownership = TABLE_OWNERSHIP[table];
  if (!values || !ownership) return null;

  if (ownership.kind === "org")
    return typeof values.organizationId === "string"
      ? values.organizationId
      : null;

  const parentId = values[ownership.parentKey];
  return typeof parentId === "string"
    ? orgOfRow(db, ownership.parentTable, parentId)
    : null;
};

/**
 * Refuse generated create, update and delete on a module's tables while the
 * module is off in the row's workspace (lib/modules). Reads stay open, so
 * turning a module off never hides what a workspace already has.
 *
 * Only workspaces the caller belongs to are checked; OrgMutationGuardPlugin
 * refuses the rest, so a stranger learns nothing about a workspace's modules.
 * A trusted service is gated too: it writes on behalf of the workspace it
 * names, so that workspace's modules apply, as its plan limits do
 */
const ModuleGatePlugin = wrapPlans<PlanWrapperFn>(
  (ctx) => {
    if (ctx.Self.name !== "Mutation") return null;

    const scope = ctx.scope as {
      isPgCreateMutation?: boolean;
      isPgUpdateMutation?: boolean;
      isPgDeleteMutation?: boolean;
      pgResource?: { name?: string };
      pgFieldResource?: { name?: string };
    };
    const op = scope.isPgCreateMutation
      ? "create"
      : scope.isPgUpdateMutation
        ? "update"
        : scope.isPgDeleteMutation
          ? "delete"
          : null;
    if (!op) return null;

    const table = scope.pgResource?.name ?? scope.pgFieldResource?.name ?? "";
    const module = moduleOfTable(table);
    if (!module) return null;

    return (plan, _, fieldArgs) => {
      const $input = fieldArgs.getRaw("input");
      const $organizationIds = context().get("organizationIds");
      const $db = context().get("db");

      sideEffect(
        [$input, $organizationIds, $db],
        async ([input, organizationIds, db]) => {
          const orgs = Array.isArray(organizationIds)
            ? (organizationIds as string[])
            : [];
          const organizationId = await targetWorkspace(
            db as Db,
            table,
            op,
            input as Record<string, unknown> | null,
          );
          if (
            !organizationId ||
            (!orgs.includes("*") && !orgs.includes(organizationId))
          )
            return;

          await assertModuleEnabled(db as ModuleDb, organizationId, module.id);
        },
      );

      return plan();
    };
  },
  (wrapper) => wrapper,
  { name: "ModuleGatePlugin" },
);

export default ModuleGatePlugin;
