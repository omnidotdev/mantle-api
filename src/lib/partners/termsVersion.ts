/**
 * The partner agreement's version guardrail. Each partner's copy is kept with
 * the program's terms version it was filled from, so once a partner was sent
 * the current version, any change to what the agreement says (its text, or a
 * program setting filled into it) must be saved as a new version. A version
 * never goes back once any partner was sent the agreement
 */

import type { CodeQuery } from "./codes";

/** Program fields filled into the agreement: GraphQL patch name, column, kind */
const AGREEMENT_FIELDS = [
  ["terms", "terms", "text"],
  ["holdDays", "hold_days", "number"],
  ["minimumPayout", "minimum_payout", "number"],
  ["buyerDiscountPercent", "buyer_discount_percent", "number"],
  ["etsyShop", "etsy_shop", "text"],
  ["linkSite", "link_site", "text"],
  ["recurringMonths", "recurring_months", "number"],
  ["haloStoreUrl", "halo_store_url", "text"],
] as const;

const same = (before: unknown, after: unknown, kind: "text" | "number") => {
  if (before == null || after == null) return before == null && after == null;
  return kind === "number"
    ? Number(before) === Number(after)
    : String(before) === String(after);
};

/**
 * Why a program patch is refused, or null when it may be saved: it changes
 * what the agreement says while a partner holds a copy of the current
 * version, without raising the version; or it lowers the version after any
 * partner was sent the agreement
 */
export const termsVersionRefusal = async (
  query: CodeQuery,
  programId: string,
  patch: Record<string, unknown>,
): Promise<string | null> => {
  const [program] = await query(
    `SELECT terms, hold_days, minimum_payout, buyer_discount_percent, etsy_shop,
            link_site, recurring_months, halo_store_url,
            terms_version,
            (SELECT count(*)::int FROM partner
              WHERE program_id = $1 AND agreement_text IS NOT NULL
                AND agreement_terms_version = prog.terms_version) AS on_current,
            (SELECT coalesce(max(agreement_terms_version), 0)::int FROM partner
              WHERE program_id = $1 AND agreement_text IS NOT NULL) AS highest_sent
       FROM partner_program prog
      WHERE id = $1`,
    [programId],
  );
  if (!program) return null;

  const current = Number(program.terms_version);
  const asked =
    "termsVersion" in patch && patch.termsVersion != null
      ? Number(patch.termsVersion)
      : current;
  const highestSent = Number(program.highest_sent);

  if (asked < current && highestSent > 0)
    return `Partners were already sent version ${highestSent} of this agreement, so its version cannot go back. Keep version ${current} or raise it.`;

  const changed = AGREEMENT_FIELDS.some(
    ([field, column, kind]) =>
      field in patch && !same(program[column], patch[field], kind),
  );
  const onCurrent = Number(program.on_current);
  if (!changed || !onCurrent || asked > current) return null;

  const partners =
    onCurrent === 1 ? "1 partner was" : `${onCurrent} partners were`;
  return `${partners} sent version ${current} of this agreement, and this change alters what it says. Save it as version ${current + 1}, so each partner's copy stays on record as sent.`;
};
