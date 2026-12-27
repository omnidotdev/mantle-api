/**
 * The partner agreement as a partner gets it: the program's terms with every
 * blank filled from the workspace's settings (legal name, state of formation,
 * entity type, privacy policy), the program (discount, rate, hold, minimum,
 * shop, terms version) and the partner (name, code, start date, payment
 * method). The values read the same as in the welcome email, so the contract
 * never disagrees with how the program is set up. An agreement with any blank
 * left is never sent
 */

import { sql } from "drizzle-orm";

import { personLegalNameSql } from "lib/people/legalName";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import { brandName } from "./emails";
import { linkSiteHost, partnerLink } from "./links";
import { toCents } from "./store";

import type { dbPool } from "lib/db/db";

/** The database, with its pool for plain queries */
type Db = typeof dbPool;

/**
 * The blanks Mantle fills, in the order the canonical template uses them.
 * `[10]` is the legacy name of the discount's number (`[10]% off`)
 */
export const AGREEMENT_PLACEHOLDERS = [
  "[BRAND]",
  "[COMPANY NAME]",
  "[STATE OF FORMATION]",
  "[ENTITY TYPE]",
  "[PARTNER NAME]",
  "[START DATE]",
  "[CODE]",
  "[DISCOUNT]",
  "[SHOP]",
  "[LINK]",
  "[RATE]",
  "[MONTHS]",
  "[HOLD DAYS]",
  "[PAYMENT METHOD]",
  "[MINIMUM]",
  "[PRIVACY URL]",
  "[VERSION]",
  "[SIGNER]",
  "[SIGNER NAME]",
  "[SIGNER TITLE]",
  "[10]",
] as const;

type Placeholder = (typeof AGREEMENT_PLACEHOLDERS)[number];

export type Rule = { rate?: string | number | null; levels?: unknown } | null;

/**
 * A commission rule's first sale date, for SQL over `commission_rule r`. The
 * UTC fallback only covers rules made before rules were dated (see
 * ruleEffectiveOnSql in ./store)
 */
const RULE_EFFECTIVE_ON = sql.raw(
  "coalesce(r.effective_on, (r.created_at at time zone 'UTC')::date)",
);

/**
 * Orders a scope's rules (`commission_rule r`) so the first is the one in
 * force on `day`, or the earliest when none is yet
 */
export const RULE_IN_FORCE_ORDER = (day: ReturnType<typeof sql>) =>
  sql`(${RULE_EFFECTIVE_ON} > ${day}), CASE WHEN ${RULE_EFFECTIVE_ON} <= ${day} THEN ${RULE_EFFECTIVE_ON} END DESC NULLS LAST, ${RULE_EFFECTIVE_ON}`;

/**
 * SQL for the partner's own rule and the program's default (as `partner_rule`
 * and `program_rule`) in force for their next sale: on `today` (the
 * workspace's day, YYYY-MM-DD), or their start when that is later. Needs
 * `partner p` and `partner_program prog`
 */
export const partnerRulesSql = (today: string) => sql`
  (SELECT jsonb_build_object('rate', r.rate, 'levels', r.levels)
     FROM commission_rule r
    WHERE r.program_id = prog.id AND r.partner_id IS NULL
    ORDER BY ${RULE_IN_FORCE_ORDER(sql`greatest(${today}::date, p.started_on)`)}
    LIMIT 1) AS program_rule,
  (SELECT CASE WHEN r.rate IS NOT NULL OR r.levels IS NOT NULL
            THEN jsonb_build_object('rate', r.rate, 'levels', r.levels) END
     FROM commission_rule r
    WHERE r.partner_id = p.id
      AND ${RULE_EFFECTIVE_ON} <= greatest(${today}::date, p.started_on)
    ORDER BY ${RULE_EFFECTIVE_ON} DESC
    LIMIT 1) AS partner_rule`;

/** A commission rule as the partner reads it, e.g. 10% or 10% and up */
export const rateText = (rule: Rule): string | null => {
  if (!rule) return null;
  if (rule.rate !== null && rule.rate !== undefined)
    return `${Number((Number(rule.rate) * 100).toFixed(2))}%`;
  const levels = Array.isArray(rule.levels)
    ? (rule.levels as { rate?: number }[])
    : [];
  const first = levels[0]?.rate;

  return typeof first === "number"
    ? `${Number((first * 100).toFixed(2))}% and up`
    : null;
};

/** A date as the agreement states it, e.g. October 1, 2026 */
const formatAgreementDate = (isoDate: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));

/** A terms version as the agreement states it, e.g. 2 (January 5, 2027) */
export const formatTermsVersion = (version: number, isoDate: string) =>
  `${version} (${formatAgreementDate(isoDate)})`;

/**
 * An amount as the partner reads it: whole dollars without cents ($25),
 * cents only when there are some ($12.50)
 */
export const formatWholeMoney = (cents: number, currency: string) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: cents % 100 === 0 ? 0 : 2,
  }).format(cents / 100);

/**
 * A payment method as it reads mid-sentence ("paid by bank transfer (ACH)"):
 * the first letter lowercased when the value is in sentence case. A name
 * with capitals of its own (PayPal, Cash App), an acronym (ACH), or a payment
 * brand (Zelle, Venmo) is kept as written
 */
const PAYMENT_BRANDS = new Set([
  "zelle",
  "venmo",
  "wise",
  "payoneer",
  "stripe",
  "remitly",
]);

export const paymentMethodMidSentence = (method: string): string => {
  const [first, ...rest] = method.trim().split(/\s+/);
  if (!first || !/^[A-Z][a-z]+\W*$/.test(first)) return method.trim();
  if (PAYMENT_BRANDS.has(first.replace(/\W+$/, "").toLowerCase()))
    return method.trim();
  if (rest.some((word) => /^\W*[A-Z][a-z]/.test(word))) return method.trim();
  const trimmed = method.trim();
  return `${trimmed.charAt(0).toLowerCase()}${trimmed.slice(1)}`;
};

/** Everything an agreement's blanks are filled from; null where unknown */
export interface AgreementFacts {
  /** The workspace's legal name, e.g. MatterForge LLC */
  companyName?: string | null;
  /** The program's name, the brand when the workspace has no legal name */
  programName?: string | null;
  stateOfFormation?: string | null;
  entityType?: string | null;
  privacyUrl?: string | null;
  partnerName?: string | null;
  /** The partner's start (YYYY-MM-DD) */
  startDate?: string | null;
  code?: string | null;
  discountPercent?: number | null;
  /** Etsy shop name, for the shop and the coupon link */
  etsyShop?: string | null;
  /** The site partner links point to without an Etsy shop, e.g. https://omni.dev */
  linkSite?: string | null;
  /** Months a referred customer earns commission from their first payment */
  recurringMonths?: number | null;
  /** The Halo store whose orders credit codes; set, partner links open its storefront */
  haloStoreId?: string | null;
  /** The Halo storefront partner links open without an Etsy shop */
  haloStoreUrl?: string | null;
  /** The partner's own rule, else the program's, in force for their next sale */
  rule?: Rule;
  holdDays?: number | null;
  paymentMethod?: string | null;
  minimumPayout?: string | null;
  currency?: string | null;
  termsVersion?: number | null;
  /** The day the terms version was set (YYYY-MM-DD) */
  termsVersionDate?: string | null;
  /** Who signs for the company: the owner sending onboarding (name, else email) */
  signerName?: string | null;
  /** Their title from the workspace settings, e.g. Owner */
  signerTitle?: string | null;
}

const trimmed = (value: string | null | undefined) => value?.trim() || null;

/**
 * The person signing for the company as the agreement and Signet's
 * countersignature line both name them: "Jane Doe, Owner", or the name alone
 * without a title
 */
export const signerText = (
  name: string | null | undefined,
  title?: string | null,
): string | null => {
  const person = trimmed(name);
  if (!person) return null;
  const role = trimmed(title);
  return role ? `${person}, ${role}` : person;
};

/** Each blank's value from the facts; null when there is nothing to fill it */
export const agreementValues = (
  facts: AgreementFacts,
): Record<Placeholder, string | null> => {
  const company = trimmed(facts.companyName);
  const brand =
    (company && brandName(company)) || trimmed(facts.programName) || null;
  const shop = trimmed(facts.etsyShop)?.toLowerCase() ?? null;
  // A program's codes live on one channel, so a Halo store's partners shop there, not on the link site
  const site =
    shop || trimmed(facts.haloStoreId) ? null : linkSiteHost(facts.linkSite);
  const code = trimmed(facts.code);
  const discount =
    facts.discountPercent == null ? null : String(facts.discountPercent);
  const method = trimmed(facts.paymentMethod);
  const link = partnerLink(
    {
      etsyShop: shop,
      haloStoreId: facts.haloStoreId,
      haloStoreUrl: facts.haloStoreUrl,
      linkSite: facts.linkSite,
    },
    code,
  );

  return {
    "[BRAND]": brand,
    "[COMPANY NAME]": company,
    "[STATE OF FORMATION]": trimmed(facts.stateOfFormation),
    "[ENTITY TYPE]": trimmed(facts.entityType),
    "[PARTNER NAME]": trimmed(facts.partnerName),
    "[START DATE]": facts.startDate
      ? formatAgreementDate(facts.startDate)
      : null,
    "[CODE]": code,
    "[DISCOUNT]": discount && `${discount}%`,
    "[SHOP]": site ?? (brand && `the ${brand}${shop ? " Etsy" : ""} shop`),
    "[LINK]": link && `\`${link}\``,
    "[RATE]": rateText(facts.rule ?? null),
    "[MONTHS]":
      facts.recurringMonths == null ? null : String(facts.recurringMonths),
    "[HOLD DAYS]": facts.holdDays == null ? null : String(facts.holdDays),
    "[PAYMENT METHOD]": method && paymentMethodMidSentence(method),
    "[MINIMUM]":
      facts.minimumPayout == null
        ? null
        : formatWholeMoney(
            toCents(String(facts.minimumPayout)),
            facts.currency || "USD",
          ),
    "[PRIVACY URL]": trimmed(facts.privacyUrl),
    "[VERSION]":
      facts.termsVersion != null && facts.termsVersionDate
        ? formatTermsVersion(facts.termsVersion, facts.termsVersionDate)
        : null,
    "[SIGNER]": signerText(facts.signerName, facts.signerTitle),
    "[SIGNER NAME]": trimmed(facts.signerName),
    "[SIGNER TITLE]": trimmed(facts.signerTitle),
    "[10]": discount,
  };
};

/**
 * Fill the facts into the program's terms. A blank with nothing to fill it
 * stays in place, so `agreementBlanks` can name it
 */
export const fillPartnerAgreement = (
  terms: string,
  facts: AgreementFacts,
): string =>
  Object.entries(agreementValues(facts)).reduce(
    (text, [placeholder, value]) =>
      value ? text.replaceAll(placeholder, value) : text,
    terms,
  );

/**
 * A blank: capitals, digits and spaces in square brackets, e.g. `[CODE]` or
 * `[10]`. A markdown link's text (`[FAQ](...)`) is not one
 */
const BLANK = /\[[A-Z0-9][A-Z0-9 ]*\](?!\()/g;

/** The blanks still left in an agreement, each once, in order of appearance */
export const agreementBlanks = (agreement: string): string[] => [
  ...new Set(agreement.match(BLANK) ?? []),
];

/** What an agreement is filled from, plus the program's terms */
export interface PartnerAgreementSource {
  terms: string | null;
  facts: AgreementFacts;
}

/**
 * Load a partner's agreement facts and their program's terms, or null when
 * the partner is not in the workspace. The partner's name is their full
 * legal name (or their company's), else their email
 */
export const loadAgreementSource = async (
  db: Db,
  organizationId: string,
  partnerId: string,
): Promise<PartnerAgreementSource | null> => {
  // Rules in force on the workspace's day, in its time zone
  const today = await workspaceDay(db, organizationId);
  const [row] = (
    await db.execute(
      sql`SELECT p.started_on::text AS started_on, p.payout_method,
                 coalesce(nullif(trim(coalesce(${personLegalNameSql}, co.name, '')), ''),
                   nullif(trim(coalesce(pe.emails[1], co.email, '')), '')) AS name,
                 prog.name AS program_name, prog.terms, prog.etsy_shop,
                 prog.link_site, prog.recurring_months,
                 prog.halo_store_id::text AS halo_store_id, prog.halo_store_url,
                 prog.buyer_discount_percent, prog.hold_days, prog.minimum_payout,
                 prog.currency, prog.terms_version,
                 prog.terms_version_date::text AS terms_version_date,
                 s.company_name, s.state_of_formation, s.entity_type, s.privacy_url,
                 s.signer_title,
                 (SELECT rc.code FROM referral_code rc
                   WHERE rc.partner_id = p.id
                   ORDER BY rc.active DESC, rc.etsy_coupon_pending, rc.created_at DESC LIMIT 1) AS code,
                 ${partnerRulesSql(today)}
            FROM partner p
            JOIN partner_program prog ON prog.id = p.program_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
            LEFT JOIN organization_settings s ON s.organization_id = p.organization_id
           WHERE p.id = ${partnerId} AND p.organization_id = ${organizationId}`,
    )
  ).rows as Record<string, unknown>[];
  if (!row) return null;

  const text = (value: unknown) => (typeof value === "string" ? value : null);
  const number = (value: unknown) =>
    value === null || value === undefined ? null : Number(value);

  return {
    terms: text(row.terms),
    facts: {
      companyName: text(row.company_name),
      programName: text(row.program_name),
      stateOfFormation: text(row.state_of_formation),
      entityType: text(row.entity_type),
      privacyUrl: text(row.privacy_url),
      partnerName: text(row.name),
      startDate: text(row.started_on),
      code: text(row.code),
      discountPercent: number(row.buyer_discount_percent),
      etsyShop: text(row.etsy_shop),
      linkSite: text(row.link_site),
      recurringMonths: number(row.recurring_months),
      haloStoreId: text(row.halo_store_id),
      haloStoreUrl: text(row.halo_store_url),
      rule: ((row.partner_rule ?? row.program_rule) as Rule) ?? null,
      holdDays: number(row.hold_days),
      paymentMethod: text(row.payout_method),
      minimumPayout:
        row.minimum_payout == null ? null : String(row.minimum_payout),
      currency: text(row.currency),
      termsVersion: number(row.terms_version),
      termsVersionDate: text(row.terms_version_date),
      signerTitle: text(row.signer_title),
    },
  };
};
