import { EXPORTABLE } from "graphile-export";
import { GraphQLError } from "graphql";
import { sideEffect } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import { isTimeZone } from "lib/time/localDay";

import type { FieldArgs } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

/** Refuse the write when the time zone it sets is not an IANA time zone */
const assertTimeZone = EXPORTABLE(
  (GraphQLError, isTimeZone) =>
    (values: unknown): void => {
      if (!values || typeof values !== "object") return;
      if (!("timezone" in values)) return;

      const timeZone = (values as { timezone?: unknown }).timezone;
      if (timeZone === null || timeZone === undefined) return;

      if (!isTimeZone(timeZone)) {
        throw new GraphQLError(
          "Choose a time zone from the list, e.g. America/Chicago",
          { extensions: { code: "BAD_USER_INPUT", field: "timezone" } },
        );
      }
    },
  [GraphQLError, isTimeZone],
);

const validate = (inputPath: string[]): PlanWrapperFn =>
  EXPORTABLE(
    (sideEffect, assertTimeZone, inputPath): PlanWrapperFn =>
      (plan, _, fieldArgs: FieldArgs) => {
        sideEffect(fieldArgs.getRaw(inputPath), assertTimeZone);

        return plan();
      },
    [sideEffect, assertTimeZone, inputPath],
  );

/**
 * Validate a workspace's time zone server-side on create and update: an IANA
 * name the runtime knows (e.g. America/Chicago), or null for UTC. Every day
 * the workspace records is read in this zone (lib/time), so a direct API
 * write must not be able to store one nothing can read
 */
const ValidateTimeZonePlugin = wrapPlans({
  Mutation: {
    createOrganizationSetting: validate(["input", "organizationSetting"]),
    updateOrganizationSetting: validate(["input", "patch"]),
  },
});

export default ValidateTimeZonePlugin;
