import { EXPORTABLE } from "graphile-export";
import { sideEffectWithPgClient } from "postgraphile/@dataplan/pg";
import { wrapPlans } from "postgraphile/utils";

import { applyPartnerLifecycle } from "lib/partners/lifecycle";

import type { PgClient, PgExecutor } from "postgraphile/@dataplan/pg";
import type { Step } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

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
 * committed, so the mutation's payload shows the row as written
 */
const PartnerLifecyclePlugin = wrapPlans({
  Mutation: {
    createPartner: afterPartnerWrite,
    updatePartner: afterPartnerWrite,
  },
});

export default PartnerLifecyclePlugin;
