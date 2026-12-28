/**
 * Finding partners by email address, for anything that lets a partner act as
 * themselves: signing in to their dashboard, and connecting their own site
 */

import { sql } from "drizzle-orm";

import type { dbPool } from "lib/db/db";

type Db = Pick<typeof dbPool, "execute">;

/**
 * Set only once a code or link sent to the address was used. The plain
 * `email_verified` claim is true for accounts that never proved theirs, so it
 * must not decide whose partnership this is
 */
export const EMAIL_PROVEN_CLAIM =
  "https://manifold.omni.dev/@omni/claims/email_verified_by_proof";

/**
 * A partner's address, ready to compare with {@link comparableEmail}: their
 * contact's first email, else their company's. Expects the partner's person as
 * `pe` and company as `co`
 */
export const PARTNER_EMAIL = sql.raw(
  "lower(trim(coalesce(nullif(trim(pe.emails[1]), ''), co.email, '')))",
);

/** An address as partners are matched by it, or null for no usable one */
export const comparableEmail = (email: unknown): string | null => {
  if (typeof email !== "string") return null;
  const address = email.trim().toLowerCase();

  return address && address.length <= 254 ? address : null;
};

/** One partnership of the person holding an address */
export interface EmailPartnership {
  partnerId: string;
  organizationId: string;
  /** The partner's own name, empty when they have none */
  partnerName: string;
  /** The company running the program, as its workspace names itself */
  brand: string;
  program: string;
}

/**
 * The partnerships of whoever holds `email`, in every workspace: approved
 * partners of an active program, with Partners on. The caller must have proof
 * that the person controls the address, and may tell them of these only
 */
export const partnershipsForEmail = async (
  db: Db,
  email: string,
): Promise<EmailPartnership[]> => {
  const address = comparableEmail(email);
  if (!address) return [];

  const { rows } = await db.execute(
    sql`SELECT p.id, p.organization_id, prog.name AS program,
               coalesce(nullif(trim(s.company_name), ''), prog.name) AS brand,
               coalesce(
                 nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''),
                 co.name,
                 ''
               ) AS partner_name
          FROM partner p
          JOIN partner_program prog ON prog.id = p.program_id
          JOIN organization_settings s ON s.organization_id = p.organization_id
          LEFT JOIN person pe ON pe.id = p.person_id
          LEFT JOIN company co ON co.id = p.company_id
         WHERE ${PARTNER_EMAIL} = ${address}
           AND p.status = 'approved'
           AND prog.status = 'active'
           AND 'partners' = ANY (s.enabled_modules)
         ORDER BY brand, program, p.created_at, p.id
         LIMIT 50`,
  );

  return (rows as Record<string, string>[]).map((row) => ({
    partnerId: String(row.id),
    organizationId: String(row.organization_id),
    partnerName: String(row.partner_name).trim(),
    brand: String(row.brand),
    program: String(row.program),
  }));
};
