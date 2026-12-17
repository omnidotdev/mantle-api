import { EXPORTABLE } from "graphile-export";
import { GraphQLError } from "graphql";
import { sideEffectWithPgClient } from "postgraphile/@dataplan/pg";
import { context, sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { assertWorkspaceAdmin } from "lib/authz";
import {
  codeUnavailableReason,
  codeUndeletableReason,
} from "lib/partners/codes";
import { applyPartnerLifecycle } from "lib/partners/lifecycle";
import { termsVersionRefusal } from "lib/partners/termsVersion";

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

/** Who is calling, as the request context holds it */
interface Caller {
  observer?: { id?: string } | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
}

/** Whether the caller writes in this workspace; anyone else is refused by OrgMutationGuardPlugin */
const writesIn = (organizationIds: unknown, organizationId: unknown) =>
  Array.isArray(organizationIds) &&
  typeof organizationId === "string" &&
  (organizationIds.includes("*") || organizationIds.includes(organizationId));

/** Before a code is created: refuse one that is taken or reserved, saying why */
const checkNewCode = async (
  db: Db,
  caller: Caller,
  values: Record<string, unknown> | null,
): Promise<void> => {
  const { organizationId, code, partnerId } = values ?? {};
  if (!writesIn(caller.organizationIds, organizationId)) return;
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
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const rowId = input?.rowId;
  if (typeof rowId !== "string") return;

  const query = queryOf(db);
  const [row] = await query(
    "SELECT organization_id FROM referral_code WHERE id = $1",
    [rowId],
  );
  if (!row || !writesIn(caller.organizationIds, row.organization_id)) return;

  const reason = await codeUndeletableReason(query, rowId);
  if (reason)
    throw new GraphQLError(reason, { extensions: { code: "CODE_IN_USE" } });
};

/**
 * Before a partner is created or edited: only owners and admins record (or
 * clear) when the partner agreement was signed, since it unlocks emailing
 * and paying the partner
 */
const checkAgreementWriter = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const patch = (input?.patch ?? input) as Record<string, unknown> | null;
  if (!patch || !("agreementSignedOn" in patch)) return;

  let organizationId = input?.patch ? null : patch.organizationId;
  if (input?.patch) {
    if (typeof input.rowId !== "string") return;
    const [row] = await queryOf(db)(
      "SELECT organization_id FROM partner WHERE id = $1",
      [input.rowId],
    );
    organizationId = row?.organization_id;
  } else if (patch.agreementSignedOn == null) return;

  if (!writesIn(caller.organizationIds, organizationId)) return;

  await assertWorkspaceAdmin(caller, organizationId as string);
};

/**
 * Before a partner is paused: refuse a pause without a reason, which the
 * owner gives the partner. A reason already stored counts when the patch
 * leaves it alone
 */
const checkPauseReason = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const patch = (input?.patch ?? input) as Record<string, unknown> | null;
  if (!patch) return;

  const given = (value: unknown) =>
    typeof value === "string" && value.trim().length > 0;
  let status = patch.status;
  let reason = patch.pauseReason;

  if (input?.patch) {
    if (typeof input.rowId !== "string") return;
    const [row] = await queryOf(db)(
      "SELECT organization_id, status, pause_reason FROM partner WHERE id = $1",
      [input.rowId],
    );
    if (!row || !writesIn(caller.organizationIds, row.organization_id)) return;
    if (!("status" in patch)) status = row.status;
    if (!("pauseReason" in patch)) reason = row.pause_reason;
  } else if (!writesIn(caller.organizationIds, patch.organizationId)) return;

  if (status === "paused" && !given(reason))
    throw new GraphQLError(
      "Say why you are pausing this partner. Their code stops earning while paused, and you tell them the reason",
      { extensions: { code: "PAUSE_REASON_REQUIRED" } },
    );
};

/**
 * Before a program is edited: refuse a change to what its agreement says
 * while a partner holds a copy of the current version, unless the version is
 * raised (lib/partners/termsVersion)
 */
const checkTermsVersion = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const patch = input?.patch as Record<string, unknown> | null | undefined;
  if (!patch || typeof input?.rowId !== "string") return;

  const query = queryOf(db);
  const [row] = await query(
    "SELECT organization_id FROM partner_program WHERE id = $1",
    [input.rowId],
  );
  if (!row || !writesIn(caller.organizationIds, row.organization_id)) return;

  const reason = await termsVersionRefusal(query, input.rowId, patch);
  if (reason)
    throw new GraphQLError(reason, {
      extensions: { code: "TERMS_VERSION_REQUIRED" },
    });
};

/** Before a partner is created or edited: the agreement writer and pause checks */
const checkPartnerWrite = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  await checkAgreementWriter(db, caller, input);
  await checkPauseReason(db, caller, input);
};

/** Run a check on the mutation's input before it writes */
const checkBefore = (
  check: (
    db: Db,
    caller: Caller,
    input: Record<string, unknown> | null,
  ) => Promise<void>,
  inputPath: string[],
  then?: PlanWrapperFn,
): PlanWrapperFn =>
  EXPORTABLE(
    (check, context, inputPath, sideEffect, then): PlanWrapperFn =>
      (plan, $source, fieldArgs: FieldArgs, info) => {
        sideEffect(
          [
            fieldArgs.getRaw(inputPath),
            context().get("observer"),
            context().get("organizationIds"),
            context().get("organizations"),
            context().get("db"),
          ],
          ([input, observer, organizationIds, organizations, db]) =>
            check(
              db as Db,
              { observer, organizationIds, organizations } as Caller,
              input as Record<string, unknown> | null,
            ),
        );

        return then ? then(plan, $source, fieldArgs, info) : plan();
      },
    [check, context, inputPath, sideEffect, then],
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
 * earning after the removal day; pausing one holds their sales for review
 * from the first day of the pause, and needs a reason. Runs once the
 * generated create or update has committed, so the mutation's payload shows
 * the row as written.
 *
 * Only owners and admins record when a partner signed their agreement,
 * which unlocks emailing and paying them.
 *
 * A program's agreement is versioned: once a partner was sent its current
 * version, a change to what it says must raise the version.
 *
 * Referral codes are reserved for good once orders used them
 * (lib/partners/codes): a taken or reserved code is refused with the reason,
 * and a used code cannot be deleted, only switched off
 */
const PartnerLifecyclePlugin = wrapPlans({
  Mutation: {
    createPartner: checkBefore(
      checkPartnerWrite,
      ["input", "partner"],
      afterPartnerWrite,
    ),
    updatePartner: checkBefore(checkPartnerWrite, ["input"], afterPartnerWrite),
    updatePartnerProgram: checkBefore(checkTermsVersion, ["input"]),
    createReferralCode: checkBefore(checkNewCode, ["input", "referralCode"]),
    deleteReferralCode: checkBefore(checkCodeDelete, ["input"]),
  },
});

export default PartnerLifecyclePlugin;
