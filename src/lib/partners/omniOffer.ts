/**
 * Omni's own partner program, offered on the other brands' dashboards. The
 * card is a plain link: nothing about the partner goes to Omni until they
 * sign in there and apply. What it pays is read live, never typed in
 */

import { sql } from "drizzle-orm";

import { workspaceDay } from "lib/time/workspaceTimeZone";
import { RULE_IN_FORCE_ORDER, rateText } from "./agreement";
import { PARTNER_EMAIL } from "./partnerEmail";

import type { dbPool } from "lib/db/db";
import type { Rule } from "./agreement";

type Db = typeof dbPool;

export interface OmniOffer {
  programId: string;
  rate: string;
  months: number;
}

/** What Omni's program pays today, or null when it takes nobody */
export const loadOmniOffer = async (
  db: Db,
  organizationId: string | null | undefined,
): Promise<OmniOffer | null> => {
  if (!organizationId) return null;
  const today = await workspaceDay(db, organizationId);
  const [row] = (
    await db.execute(
      sql`SELECT prog.id, prog.recurring_months,
                 (SELECT jsonb_build_object('rate', r.rate, 'levels', r.levels)
                    FROM commission_rule r
                   WHERE r.program_id = prog.id AND r.partner_id IS NULL
                   ORDER BY ${RULE_IN_FORCE_ORDER(sql`${today}::date`)} LIMIT 1) AS rule
            FROM partner_program prog
            JOIN organization_settings s ON s.organization_id = prog.organization_id
           WHERE prog.organization_id = ${organizationId}
             AND prog.status = 'active'
             AND 'partners' = ANY (s.enabled_modules)
           ORDER BY prog.created_at, prog.id LIMIT 1`,
    )
  ).rows as Record<string, unknown>[];
  const rate = row && rateText(row.rule as Rule);
  const months = Number(row?.recurring_months ?? 0);

  return row && rate && months > 0
    ? { programId: String(row.id), rate, months }
    : null;
};

/** Whether a partner of another program is in Omni's, or has asked to be */
export const inProgramToo = async (
  db: Db,
  partnerId: string,
  programId: string,
): Promise<boolean> =>
  (
    await db.execute(
      sql`WITH me AS (
            SELECT ${PARTNER_EMAIL} AS email
              FROM partner p
              LEFT JOIN person pe ON pe.id = p.person_id
              LEFT JOIN company co ON co.id = p.company_id
             WHERE p.id = ${partnerId}
          )
          SELECT 1
            FROM partner p
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
           WHERE p.program_id = ${programId}
             AND ${PARTNER_EMAIL} = (SELECT email FROM me)
          UNION ALL
          SELECT 1
            FROM partner_application a
           WHERE a.program_id = ${programId}
             AND a.status IN ('new', 'declined')
             AND a.email = (SELECT email FROM me)
           LIMIT 1`,
    )
  ).rows.length > 0;
