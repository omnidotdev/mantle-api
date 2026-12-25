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
import {
  linkCodeRefusal,
  linkProgramMonthsRefusal,
  sharesReferralLink,
} from "lib/partners/links";
import {
  followSettingsChange,
  termsVersionRefusal,
} from "lib/partners/termsVersion";

import type { CodeQuery } from "lib/partners/codes";
import type { PgClient, PgExecutor } from "postgraphile/@dataplan/pg";
import type { FieldArgs, Multistep, Step } from "postgraphile/grafast";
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

const text = (value: unknown) => (typeof value === "string" ? value : null);

/**
 * Before a code is created: refuse one that is taken or reserved, or one the
 * program's referral link cannot carry, saying why
 */
const checkNewCode = async (
  db: Db,
  caller: Caller,
  values: Record<string, unknown> | null,
): Promise<void> => {
  const { organizationId, code, partnerId } = values ?? {};
  if (!writesIn(caller.organizationIds, organizationId)) return;
  if (typeof code !== "string" || typeof partnerId !== "string") return;

  const query = queryOf(db);
  const [program] = await query(
    `SELECT prog.etsy_shop, prog.halo_store_id::text AS halo_store_id,
            prog.link_site
       FROM partner p JOIN partner_program prog ON prog.id = p.program_id
      WHERE p.id = $1`,
    [partnerId],
  );
  const tooShort = program
    ? linkCodeRefusal(
        {
          etsyShop: text(program.etsy_shop),
          haloStoreId: text(program.halo_store_id),
          linkSite: text(program.link_site),
        },
        code,
      )
    : null;
  if (tooShort)
    throw new GraphQLError(tooShort, { extensions: { code: "INVALID_CODE" } });

  const reason = await codeUnavailableReason(
    query,
    organizationId as string,
    code,
    partnerId,
  );
  if (reason)
    throw new GraphQLError(reason, { extensions: { code: "CODE_TAKEN" } });
};

/**
 * Before a program is edited: refuse giving it a referral link (a link site
 * and neither an Etsy shop nor a Halo store) while a partner's active code is one the link cannot
 * carry, naming the code
 */
const checkLinkCodes = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const patch = input?.patch as Record<string, unknown> | null | undefined;
  if (!patch || typeof input?.rowId !== "string") return;
  if (
    !("linkSite" in patch) &&
    !("etsyShop" in patch) &&
    !("haloStoreId" in patch)
  )
    return;

  const query = queryOf(db);
  const [row] = await query(
    "SELECT organization_id, etsy_shop, halo_store_id::text AS halo_store_id, link_site FROM partner_program WHERE id = $1",
    [input.rowId],
  );
  if (!row || !writesIn(caller.organizationIds, row.organization_id)) return;

  const program = {
    etsyShop: "etsyShop" in patch ? text(patch.etsyShop) : text(row.etsy_shop),
    haloStoreId:
      "haloStoreId" in patch
        ? text(patch.haloStoreId)
        : text(row.halo_store_id),
    linkSite: "linkSite" in patch ? text(patch.linkSite) : text(row.link_site),
  };
  if (!sharesReferralLink(program)) return;

  const codes = await query(
    `SELECT rc.code FROM referral_code rc
       JOIN partner p ON p.id = rc.partner_id
      WHERE p.program_id = $1 AND rc.active
      ORDER BY rc.code`,
    [input.rowId],
  );
  const refused = codes
    .map((c) => String(c.code))
    .find((code) => linkCodeRefusal(program, code));
  if (refused)
    throw new GraphQLError(
      `${refused} is too short to work in a referral link. Give that partner a code of at least 2 letters or digits, or switch it off, before adding a link site`,
      { extensions: { code: "INVALID_CODE" } },
    );
};

const number = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

const monthsRefused = (reason: string) =>
  new GraphQLError(reason, {
    extensions: { code: "RECURRING_MONTHS_REQUIRED" },
  });

/**
 * Before a program is created: refuse a program whose partners share a
 * referral link without recurring months, which its agreement states
 */
const checkNewProgram = async (
  _db: Db,
  caller: Caller,
  values: Record<string, unknown> | null,
): Promise<void> => {
  if (!values || !writesIn(caller.organizationIds, values.organizationId))
    return;

  const reason = linkProgramMonthsRefusal({
    etsyShop: text(values.etsyShop),
    haloStoreId: text(values.haloStoreId),
    linkSite: text(values.linkSite),
    recurringMonths: number(values.recurringMonths),
  });
  if (reason) throw monthsRefused(reason);
};

/**
 * Before a program is edited: refuse making it one whose partners share a
 * referral link without recurring months, or clearing the months on one. An
 * edit that touches neither its channels nor its months is left alone
 */
const checkLinkMonths = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  const patch = input?.patch as Record<string, unknown> | null | undefined;
  if (!patch || typeof input?.rowId !== "string") return;
  if (
    !("linkSite" in patch) &&
    !("etsyShop" in patch) &&
    !("haloStoreId" in patch) &&
    !("recurringMonths" in patch)
  )
    return;

  const [row] = await queryOf(db)(
    `SELECT organization_id, etsy_shop, halo_store_id::text AS halo_store_id,
            link_site, recurring_months
       FROM partner_program WHERE id = $1`,
    [input.rowId],
  );
  if (!row || !writesIn(caller.organizationIds, row.organization_id)) return;

  const after = (key: string, column: string) =>
    key in patch ? patch[key] : row[column];
  const reason = linkProgramMonthsRefusal({
    etsyShop: text(after("etsyShop", "etsy_shop")),
    haloStoreId: text(after("haloStoreId", "halo_store_id")),
    linkSite: text(after("linkSite", "link_site")),
    recurringMonths: number(after("recurringMonths", "recurring_months")),
  });
  if (reason) throw monthsRefused(reason);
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

/** Before a program is edited: the terms version, referral link and recurring months checks */
const checkProgramWrite = async (
  db: Db,
  caller: Caller,
  input: Record<string, unknown> | null,
): Promise<void> => {
  await checkTermsVersion(db, caller, input);
  await checkLinkCodes(db, caller, input);
  await checkLinkMonths(db, caller, input);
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

/** A generated create, update or delete payload, whose write can run inside a wrapper */
interface WrappablePayload {
  get: (key: "result") => {
    wrap: (
      $dependencies: Multistep,
      attributes: readonly string[],
      callback: (
        run: (client: PgClient) => Promise<unknown>,
        pgClient: PgClient,
        input: unknown,
      ) => Promise<unknown>,
    ) => void;
  };
}

/** The workspace a settings mutation writes, from its input, read in its transaction */
const settingsWorkspace = async (
  query: CodeQuery,
  input: Record<string, unknown> | null,
): Promise<string | null> => {
  const created = input?.organizationSetting as
    | Record<string, unknown>
    | undefined;
  if (created) return text(created.organizationId);
  if (typeof input?.rowId !== "string") return null;

  const [row] = await query(
    "SELECT organization_id FROM organization_settings WHERE id = $1",
    [input.rowId],
  );
  return text(row?.organization_id);
};

/**
 * Run a workspace settings write and, in the same transaction, raise the
 * terms version of each program whose agreement it changes while a partner
 * holds the current version (lib/partners/termsVersion)
 */
const followSettingsWrite = async (
  run: (client: PgClient) => Promise<unknown>,
  pgClient: PgClient,
  input: unknown,
): Promise<unknown> => {
  const query: CodeQuery = async (text, values) =>
    (await pgClient.query<Record<string, unknown>>({ text, values })).rows;
  const organizationId = await settingsWorkspace(
    query,
    input as Record<string, unknown> | null,
  );
  if (!organizationId) return run(pgClient);

  return followSettingsChange(query, organizationId, () => run(pgClient));
};

const settingsWrite: PlanWrapperFn = EXPORTABLE(
  (followSettingsWrite): PlanWrapperFn =>
    (plan, _$source, fieldArgs: FieldArgs) => {
      const $payload = plan();
      ($payload as unknown as WrappablePayload)
        .get("result")
        .wrap(fieldArgs.getRaw(["input"]), [], followSettingsWrite);

      return $payload;
    },
  [followSettingsWrite],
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
 * version, a change to what it says must raise the version. A program edit
 * is refused without it; a workspace legal setting the agreement states
 * raises it on its own, in the same transaction.
 *
 * Referral codes are reserved for good once orders used them
 * (lib/partners/codes): a taken or reserved code is refused with the reason,
 * and a used code cannot be deleted, only switched off. In a program whose
 * partners share a referral link, a code the link cannot carry (a single
 * character) is refused, and so is adding a link site while one is active.
 * Such a program needs recurring months, which its agreement states: a
 * program saved as one without them is refused
 */
const PartnerLifecyclePlugin = wrapPlans({
  Mutation: {
    createPartner: checkBefore(
      checkPartnerWrite,
      ["input", "partner"],
      afterPartnerWrite,
    ),
    updatePartner: checkBefore(checkPartnerWrite, ["input"], afterPartnerWrite),
    createPartnerProgram: checkBefore(checkNewProgram, [
      "input",
      "partnerProgram",
    ]),
    updatePartnerProgram: checkBefore(checkProgramWrite, ["input"]),
    createOrganizationSetting: settingsWrite,
    updateOrganizationSetting: settingsWrite,
    deleteOrganizationSetting: settingsWrite,
    createReferralCode: checkBefore(checkNewCode, ["input", "referralCode"]),
    deleteReferralCode: checkBefore(checkCodeDelete, ["input"]),
  },
});

export default PartnerLifecyclePlugin;
