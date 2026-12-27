import { EXPORTABLE } from "graphile-export";
import { sideEffectWithPgClient } from "postgraphile/@dataplan/pg";
import { wrapPlans } from "postgraphile/utils";

import type { PgClient, PgExecutor } from "postgraphile/@dataplan/pg";
import type { FieldArgs, Step } from "postgraphile/grafast";

type MutationStep = Step & { get: (attr: string) => Step };
type PayloadStep = Step & { get: (key: "result") => MutationStep };

/**
 * Before a person update: when it changes email consent, record now as the
 * last consent change. Runs in the mutation's transaction (rolled back with
 * it) and only inside the caller's workspaces
 */
const stampOnUpdate = EXPORTABLE(
  () =>
    async (
      pgClient: PgClient,
      { rowId, patch }: { rowId: unknown; patch: unknown },
    ): Promise<void> => {
      const consent = (patch as { emailConsent?: unknown } | null)
        ?.emailConsent;
      if (typeof rowId !== "string" || typeof consent !== "boolean") return;

      await pgClient.query({
        text: `UPDATE person
                  SET email_consent_changed_at = now()
                WHERE id::text = $1
                  AND email_consent IS DISTINCT FROM $2
                  AND (coalesce(current_setting('app.service_auth', true), '') = 'true'
                       OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[]))`,
        values: [rowId, consent],
      });
    },
  [],
);

/** After a person is created with an explicit email consent: record when */
const stampOnCreate = EXPORTABLE(
  () =>
    async (
      pgClient: PgClient,
      { id, person }: { id: unknown; person: unknown },
    ): Promise<void> => {
      const consent = (person as { emailConsent?: unknown } | null)
        ?.emailConsent;
      if (typeof id !== "string" || consent !== true) return;

      await pgClient.query({
        text: "UPDATE person SET email_consent_changed_at = now() WHERE id::text = $1",
        values: [id],
      });
    },
  [],
);

/**
 * Email consent changes made in the app record when they happened
 * (`person.email_consent_changed_at`, which only the server writes), as the
 * event webhooks do, so a late or replayed event about an older consent never
 * overrides a newer choice
 */
const EmailConsentStampPlugin = wrapPlans((build) => {
  const pgExecutor = build.pgExecutor as PgExecutor;

  return {
    Mutation: {
      updatePerson: (plan, _$source, fieldArgs: FieldArgs) => {
        sideEffectWithPgClient(
          pgExecutor,
          {
            rowId: fieldArgs.getRaw(["input", "rowId"]),
            patch: fieldArgs.getRaw(["input", "patch"]),
          },
          stampOnUpdate,
        );

        return plan();
      },
      createPerson: (plan, _$source, fieldArgs: FieldArgs) => {
        const $payload = plan();
        const $mutation = ($payload as unknown as PayloadStep).get("result");
        sideEffectWithPgClient(
          pgExecutor,
          {
            id: $mutation.get("id"),
            person: fieldArgs.getRaw(["input", "person"]),
          },
          stampOnCreate,
        );

        return $payload;
      },
    },
  };
});

export default EmailConsentStampPlugin;
