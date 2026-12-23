/**
 * Partner links as the agreement and the welcome email state them. Mirrors
 * mantle-app `features/partners/links` so a partner reads the same link
 * everywhere
 */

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
 * The link a partner shares: the Etsy coupon link when the program names an
 * Etsy shop, else the link site's referral link
 */
export const partnerLink = (
  program: { etsyShop?: string | null; linkSite?: string | null },
  code: string | null | undefined,
): string | null =>
  program.etsyShop?.trim()
    ? etsyCouponLink(program.etsyShop, code)
    : siteReferralLink(program.linkSite, code);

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
