import { EXPORTABLE } from "graphile-export";
import { GraphQLError } from "graphql";
import { sideEffectWithPgClient } from "postgraphile/@dataplan/pg";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import {
  codeUnavailableReason,
  codeUndeletableReason,
} from "lib/partners/codes";
import { applyPartnerLifecycle } from "lib/partners/lifecycle";

import type { CodeQuery } from "lib/partners/codes";
import type { PgClient, PgExecutor } from "postgraphile/@dataplan/pg";
import type { FieldArgs, Step } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

/** The request's database pool, which autocommits each statement */
interface Db {
  $client: {
    query: (
      text: string,
      values: unknown[],
    ) => Promise<{ rows: Record<string, unknown>[] }>;
  };
}

const queryOf =
  (db: Db): CodeQuery =>
  async (text, values) =>
    (await db.$client.query(text, values)).rows;

/** Whether the caller writes in this workspace; anyone else is refused by OrgMutationGuardPlugin */
const writesIn = (organizationIds: unknown, organizationId: unknown) =>
  Array.isArray(organizationIds) &&
  typeof organizationId === "string" &&
  (organizationIds.includes("*") || organizationIds.includes(organizationId));

/** Before a code is created: refuse one that is taken or reserved, saying why */
const checkNewCode = async (
  db: Db,
  organizationIds: unknown,
  values: Record<string, unknown> | null,
): Promise<void> => {
  const { organizationId, code, partnerId } = values ?? {};
  if (!writesIn(organizationIds, organizationId)) return;
  if (typeof code !== "string" || typeof partnerId !== "string") return;

  const reason = await codeUnavailableReason(
    queryOf(db),
    organizationId as string,
    code,
    partnerId,
  );
  if (reason)
    throw new GraphQLError(reason, { extensions: { code: "CODE_TAKEN" } });
};

/** Before a code is deleted: refuse one orders used, saying why */
const checkCodeDelete = async (
  db: Db,
  organizationIds: unknown,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const rowId = input?.rowId;
  if (typeof rowId !== "string") return;

  const query = queryOf(db);
  const [row] = await query(
    "SELECT organization_id FROM referral_code WHERE id = $1",
    [rowId],
  );
  if (!row || !writesIn(organizationIds, row.organization_id)) return;

  const reason = await codeUndeletableReason(query, rowId);
  if (reason)
    throw new GraphQLError(reason, { extensions: { code: "CODE_IN_USE" } });
};

/** Run a check on the mutation's input before it writes */
const checkBefore = (
  check: (
    db: Db,
    organizationIds: unknown,
    input: Record<string, unknown> | null,
  ) => Promise<void>,
  inputPath: string[],
): PlanWrapperFn =>
  EXPORTABLE(
    (check, context, inputPath, sideEffect): PlanWrapperFn =>
      (plan, _, fieldArgs: FieldArgs) => {
        sideEffect(
          [
            fieldArgs.getRaw(inputPath),
            context().get("organizationIds"),
            context().get("db"),
          ],
          ([input, organizationIds, db]) =>
            check(
              db as Db,
              organizationIds,
              input as Record<string, unknown> | null,
            ),
        );

        return plan();
      },
    [check, context, inputPath, sideEffect],
  );

/** The generated CRUD payload plan and the written row it reads from */
interface PayloadStep {
  get: (key: "result") => {
    resource: { executor: PgExecutor };
    get: (attr: string) => Step;
  };
}

/** After the written partner row commits, bring its dates in line with its status */
const followPartnerStatus = async (
  pgClient: PgClient,
  rowId: unknown,
): Promise<void> => {
  if (typeof rowId !== "string") return;

  await applyPartnerLifecycle(
    (text, values) => pgClient.query({ text, values }),
    rowId,
  );
};

const afterPartnerWrite: PlanWrapperFn = EXPORTABLE(
  (followPartnerStatus, sideEffectWithPgClient): PlanWrapperFn =>
    (plan) => {
      const $payload = plan();
      if (!$payload) return $payload;
      const $row = ($payload as unknown as PayloadStep).get("result");

      sideEffectWithPgClient(
        $row.resource.executor,
        $row.get("id"),
        followPartnerStatus,
      );

      return $payload;
    },
  [followPartnerStatus, sideEffectWithPgClient],
);

/**
 * Partners module: a partner's status change has the same effect whichever
 * client makes it (lib/partners/lifecycle). Removing a partner ends their
 * earning on the removal day; pausing one holds their sales for review from
 * the first day of the pause. Runs once the generated create or update has
 * committed, so the mutation's payload shows the row as written.
 *
 * Referral codes are reserved for good once orders used them
 * (lib/partners/codes): a taken or reserved code is refused with the reason,
 * and a used code cannot be deleted, only switched off
 */
const PartnerLifecyclePlugin = wrapPlans({
  Mutation: {
    createPartner: afterPartnerWrite,
    updatePartner: afterPartnerWrite,
    createReferralCode: checkBefore(checkNewCode, ["input", "referralCode"]),
    deleteReferralCode: checkBefore(checkCodeDelete, ["input"]),
  },
});

export default PartnerLifecyclePlugin;
