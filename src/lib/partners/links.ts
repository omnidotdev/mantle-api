/**
 * Partner links as the agreement and the welcome email state them. Mirrors
 * mantle-app `features/partners/links` so a partner reads the same link
 * everywhere
 */

import { haloStoreLink } from "./haloLink";

/** Where a program's partner codes can live: its Etsy shop, Halo store and link site */
export interface ProgramChannels {
  etsyShop?: string | null;
  haloStoreId?: string | null;
  linkSite?: string | null;
}

/**
 * A partner's Etsy link that applies their code at checkout, e.g.
 * `https://matterforgeco.etsy.com?coupon=AUDREY`, or null without a shop or
 * code. Etsy codes are case-sensitive, so the code stays as created
 */
export const etsyCouponLink = (
  shop: string | null | undefined,
  code: string | null | undefined,
): string | null => {
  const host = shop?.trim().toLowerCase();
  const value = code?.trim();
  if (!host || !value) return null;

  return `https://${host}.etsy.com?coupon=${value}`;
};

/**
 * A partner's link to the program's link site's home page with their code,
 * lowercased, as `ref`, e.g. `https://omni.dev/?ref=jane`, or null without a
 * site or code
 */
export const siteReferralLink = (
  site: string | null | undefined,
  code: string | null | undefined,
): string | null => {
  const ref = code?.trim().toLowerCase();
  if (!site?.trim() || !ref) return null;

  let url: URL;
  try {
    url = new URL("/", site.trim().toLowerCase());
  } catch {
    return null;
  }
  url.searchParams.set("ref", ref);

  return url.toString().toLowerCase();
};

/**
 * The link a partner shares, as their code's channel reads the program (see
 * mantle-app `features/partners/codeChannel`): the Etsy coupon link when it
 * names an Etsy shop, else the Halo storefront link when it names a Halo
 * store, else the link site's referral link, else the storefront link. Null
 * when none can be made
 */
export const partnerLink = (
  program: ProgramChannels & { haloStoreUrl?: string | null },
  code: string | null | undefined,
): string | null => {
  if (program.etsyShop?.trim()) return etsyCouponLink(program.etsyShop, code);
  if (program.haloStoreId?.trim())
    return haloStoreLink(program.haloStoreUrl, code);

  return (
    siteReferralLink(program.linkSite, code) ??
    haloStoreLink(program.haloStoreUrl, code)
  );
};

/**
 * What a referral link's `ref` carries, as the link site, the identity
 * provider and `@omnidotdev/providers/referral` read it: 2 to 40 lowercase
 * letters, digits and dashes. A longer or shorter one is dropped on the way
 */
const REF = /^[a-z0-9-]{2,40}$/;

/**
 * Whether a program's partner link carries the code as `ref`: a link site and
 * neither an Etsy shop nor a Halo store, whose codes live there instead (as
 * lib/partners/channelCodes programChannel and mantle-app
 * `features/partners/codeChannel` read a program)
 */
export const sharesReferralLink = (program: ProgramChannels): boolean =>
  !program.etsyShop?.trim() &&
  !program.haloStoreId?.trim() &&
  !!program.linkSite?.trim();

/**
 * Why a code cannot be a partner's in this program, or null when it can: a
 * code the program's referral link cannot carry would credit no one
 */
export const linkCodeRefusal = (
  program: ProgramChannels,
  code: string,
): string | null =>
  sharesReferralLink(program) && !REF.test(code.trim().toLowerCase())
    ? `${code} is too short to work in a referral link. Codes in this program need at least 2 letters or digits`
    : null;

/** The link site's host as a partner reads it, e.g. omni.dev */
export const linkSiteHost = (
  site: string | null | undefined,
): string | null => {
  try {
    return site?.trim() ? new URL(site.trim().toLowerCase()).host : null;
  } catch {
    return null;
  }
};

/**
 * Why a program cannot be saved as it stands, or null when it can: one whose
 * partners share a referral link needs recurring months, since its agreement
 * states how many months a referred customer's invoices earn
 */
export const linkProgramMonthsRefusal = (
  program: ProgramChannels & { recurringMonths?: number | null },
): string | null =>
  sharesReferralLink(program) &&
  !(typeof program.recurringMonths === "number" && program.recurringMonths >= 1)
    ? "A program whose partners share a link needs Recurring months: how many months a referred customer earns commission"
    : null;
