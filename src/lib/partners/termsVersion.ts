/**
 * The partner agreement's version guardrail. Each partner's copy is kept with
 * the program's terms version it was filled from (its text, sha256 and that
 * version), so once a partner was sent the current version, any change to
 * what the agreement says must come with a new version, and a version always
 * names one text. A version never goes back once any partner was sent the
 * agreement.
 *
 * A program change (its terms or a program setting filled into them) is
 * refused without a raised version, so the owner picks it. A workspace legal
 * setting (legal name, state of formation, entity type, signer title, privacy
 * policy) or the program's default commission rate changing the text raises
 * the version by one on its own. A partner's own rate never does: it is a
 * one-off deal, not a change to the program's agreement
 */

import { isTimeZone, localDay } from "lib/time/localDay";
import { fillPartnerAgreement, rateText } from "./agreement";

import type { AgreementFacts, Rule } from "./agreement";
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

/**
 * Program fields that only change the agreement in some setups: the name is
 * the brand when the workspace has no legal name, the currency writes the
 * minimum payment, and a Halo store decides which link and shop it names.
 * Compared through the filled text
 */
const FILLED_FIELDS = [
  ...AGREEMENT_FIELDS,
  ["name", "name", "text"],
  ["currency", "currency", "text"],
  ["haloStoreId", "halo_store_id", "text"],
] as const;

/** The program and workspace columns the agreement is filled from */
const PROGRAM_COLUMNS = `prog.id, prog.organization_id, prog.terms, prog.name,
  prog.etsy_shop, prog.link_site, prog.recurring_months, prog.halo_store_url,
  prog.halo_store_id::text AS halo_store_id,
  prog.buyer_discount_percent, prog.hold_days, prog.minimum_payout,
  prog.currency, prog.terms_version,
  s.company_name, s.state_of_formation, s.entity_type, s.privacy_url,
  s.signer_title, s.timezone`;

/** How many partners hold the program's current version (`partner_program prog`) */
const ON_CURRENT = `(SELECT count(*)::int FROM partner
  WHERE program_id = prog.id AND agreement_text IS NOT NULL
    AND agreement_terms_version = prog.terms_version)`;

const same = (before: unknown, after: unknown, kind: "text" | "number") => {
  if (before == null || after == null) return before == null && after == null;
  return kind === "number"
    ? Number(before) === Number(after)
    : String(before) === String(after);
};

const text = (value: unknown) => (typeof value === "string" ? value : null);

const number = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

/**
 * The agreement as the program and workspace fill it, the same for every
 * partner: what each partner brings (name, code, link, start date, payment
 * method, who countersigns) and the rate (compared on its own, by date) are
 * left as their blanks, or written around them. Null without terms
 */
const programAgreementText = (row: Record<string, unknown>): string | null => {
  const terms = text(row.terms)?.trim();
  if (!terms) return null;

  const facts: AgreementFacts = {
    companyName: text(row.company_name),
    programName: text(row.name),
    stateOfFormation: text(row.state_of_formation),
    entityType: text(row.entity_type),
    privacyUrl: text(row.privacy_url),
    partnerName: "[PARTNER NAME]",
    startDate: null,
    code: "[CODE]",
    discountPercent: number(row.buyer_discount_percent),
    etsyShop: text(row.etsy_shop),
    linkSite: text(row.link_site),
    recurringMonths: number(row.recurring_months),
    haloStoreId: text(row.halo_store_id),
    haloStoreUrl: text(row.halo_store_url),
    rule: null,
    holdDays: number(row.hold_days),
    paymentMethod: "[PAYMENT METHOD]",
    minimumPayout:
      row.minimum_payout == null ? null : String(row.minimum_payout),
    currency: text(row.currency),
    termsVersion: null,
    termsVersionDate: null,
    signerName: "[SIGNER NAME]",
    signerTitle: text(row.signer_title),
  };

  return fillPartnerAgreement(terms, facts);
};

/**
 * Raise a program's terms version by one, dated the workspace's today, if it
 * is still `fromVersion` (so two replicas never raise it twice). Returns
 * whether it was raised
 */
const raiseTermsVersion = async (
  query: CodeQuery,
  program: Record<string, unknown>,
): Promise<boolean> => {
  const raised = await query(
    `UPDATE partner_program
        SET terms_version = terms_version + 1,
            terms_version_date = $3::date,
            updated_at = now()
      WHERE id = $1 AND terms_version = $2
  RETURNING id`,
    [
      program.id,
      Number(program.terms_version),
      localDay(text(program.timezone)),
    ],
  );

  return raised.length > 0;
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
    `SELECT ${PROGRAM_COLUMNS},
            ${ON_CURRENT} AS on_current,
            (SELECT coalesce(max(agreement_terms_version), 0)::int FROM partner
              WHERE program_id = $1 AND agreement_text IS NOT NULL) AS highest_sent
       FROM partner_program prog
       LEFT JOIN organization_settings s ON s.organization_id = prog.organization_id
      WHERE prog.id = $1`,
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

  const patched = { ...program };
  for (const [field, column] of FILLED_FIELDS)
    if (field in patch) patched[column] = patch[field];

  const changed =
    AGREEMENT_FIELDS.some(
      ([field, column, kind]) =>
        field in patch && !same(program[column], patch[field], kind),
    ) || programAgreementText(program) !== programAgreementText(patched);
  const onCurrent = Number(program.on_current);
  if (!changed || !onCurrent || asked > current) return null;

  const partners =
    onCurrent === 1 ? "1 partner was" : `${onCurrent} partners were`;
  return `${partners} sent version ${current} of this agreement, and this change alters what it says. Save it as version ${current + 1}, so each partner's copy stays on record as sent.`;
};

/** The workspace's programs with their filled agreement, keyed by program */
const programTexts = async (query: CodeQuery, organizationId: string) =>
  new Map(
    (
      await query(
        `SELECT ${PROGRAM_COLUMNS}, ${ON_CURRENT} AS on_current
           FROM partner_program prog
           LEFT JOIN organization_settings s ON s.organization_id = prog.organization_id
          WHERE prog.organization_id = $1`,
        [organizationId],
      )
    ).map((row) => [
      String(row.id),
      {
        row,
        text: programAgreementText(row),
        onCurrent: Number(row.on_current),
      },
    ]),
  );

/**
 * Make a change to a workspace's legal settings through `change`, in the
 * transaction `query` runs in, then raise by one the terms version of each
 * program whose agreement now reads differently while a partner holds its
 * current version. A program nobody holds the current version of is edited
 * in place. Returns what `change` returned
 */
export const followSettingsChange = async <T>(
  query: CodeQuery,
  organizationId: string,
  change: () => Promise<T>,
): Promise<T> => {
  const before = await programTexts(query, organizationId);
  const result = await change();
  const after = await programTexts(query, organizationId);

  for (const [id, program] of after) {
    const was = before.get(id)?.text ?? null;
    if (!program.onCurrent || !program.text || !was || was === program.text)
      continue;
    await raiseTermsVersion(query, program.row);
  }

  return result;
};

/**
 * Order a program's default rules (`commission_rule r`) so the first is the
 * one in force on day `$n`, the same order the agreement fills its rate by
 */
const ruleInForceOrder = (day: string) => {
  const effective =
    "coalesce(r.effective_on, (r.created_at at time zone 'UTC')::date)";
  return `(${effective} > ${day}), CASE WHEN ${effective} <= ${day} THEN ${effective} END DESC NULLS LAST, ${effective}`;
};

/**
 * Raise by one the terms version of each program (of the workspace, or only
 * `programIds`) whose default rate now fills the agreement differently from
 * what a partner holding its current version was sent: the rate in force on
 * their agreement's day, among the default rules there were when it was
 * sent, against the rate in force today. Catches a default rate change taking
 * effect today, a scheduled one whose day came, and a change replaced or
 * cancelled since. Partners' own rates are left out. Idempotent: once raised,
 * nobody holds the new version. Returns the programs raised
 */
export const followDefaultRates = async (
  query: CodeQuery,
  organizationId: string,
  programIds?: string[],
): Promise<string[]> => {
  const programs = await query(
    `SELECT prog.id, prog.terms, prog.terms_version, s.timezone
       FROM partner_program prog
       LEFT JOIN organization_settings s ON s.organization_id = prog.organization_id
      WHERE prog.organization_id = $1
        AND ($2::uuid[] IS NULL OR prog.id = ANY ($2::uuid[]))
        AND prog.terms LIKE '%[RATE]%'
        AND ${ON_CURRENT} > 0`,
    [organizationId, programIds ?? null],
  );

  const raised: string[] = [];
  for (const program of programs) {
    const zone = isTimeZone(program.timezone) ? program.timezone : "UTC";
    const today = localDay(zone);
    const [now] = await query(
      `SELECT jsonb_build_object('rate', r.rate, 'levels', r.levels) AS rule
         FROM commission_rule r
        WHERE r.program_id = $1 AND r.partner_id IS NULL
        ORDER BY ${ruleInForceOrder("$2::date")}
        LIMIT 1`,
      [program.id, today],
    );
    const sent = await query(
      `SELECT (SELECT jsonb_build_object('rate', r.rate, 'levels', r.levels)
                 FROM commission_rule r
                WHERE r.program_id = p.program_id AND r.partner_id IS NULL
                  AND r.created_at <= coalesce(p.agreement_sent_at, now())
                ORDER BY ${ruleInForceOrder(
                  "greatest(coalesce((p.agreement_sent_at at time zone $3)::date, $4::date), p.started_on)",
                )}
                LIMIT 1) AS rule
         FROM partner p
        WHERE p.program_id = $1 AND p.agreement_text IS NOT NULL
          AND p.agreement_terms_version = $2`,
      [program.id, Number(program.terms_version), zone, today],
    );

    const rate = rateText((now?.rule as Rule) ?? null);
    if (sent.every((p) => rateText((p.rule as Rule) ?? null) === rate))
      continue;
    if (await raiseTermsVersion(query, program))
      raised.push(String(program.id));
  }

  return raised;
};
