/**
 * Pure rules for subscription referrals (lib/partners/omniReferrals): money
 * in the minor units billing reports, the recurring window, and the email
 * hash self-referral is checked with
 */

import { createHash } from "node:crypto";

import { canonicalReferralEmail } from "@omnidotdev/providers/referral";

/** Currencies billed in whole units (no minor unit) */
const ZERO_DECIMAL = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

/** Currencies billed in thousandths */
const THREE_DECIMAL = new Set(["BHD", "JOD", "KWD", "OMR", "TND"]);

/**
 * An amount in the currency's minor units, as billing reports it, in
 * hundredths (what the ledger stores, numeric(12,2))
 */
export const minorToCents = (amount: number, currency: string): number => {
  const code = currency.toUpperCase();

  if (ZERO_DECIMAL.has(code)) return Math.round(amount * 100);
  if (THREE_DECIMAL.has(code)) return Math.round(amount / 10);

  return Math.round(amount);
};

const DAY_MS = 86_400_000;

/** A UTC day `months` calendar months after `day`, clamped to the month's last day */
const addMonths = (day: Date, months: number): Date => {
  const target = new Date(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + months, 1),
  );
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day.getUTCDate(), lastDay));

  return target;
};

/**
 * Whether a payment earns, given the referred customer's first paid invoice.
 * With recurring months, payments earn until the same day that many months
 * later (UTC days, so a renewal paid on the anniversary never earns whatever
 * its time). Without, only the first paid invoice earns
 */
export const paidWithinWindow = (
  firstPaidAt: string,
  paidAt: string,
  recurringMonths: number | null,
): boolean => {
  const first = Date.parse(firstPaidAt);
  const paid = Date.parse(paidAt);

  if (recurringMonths === null) return paid <= first;

  const firstDay = new Date(Math.floor(first / DAY_MS) * DAY_MS);

  return paid < addMonths(firstDay, recurringMonths).getTime();
};

/** Hex SHA-256 of a lowercased, trimmed email, as the identity provider sends it */
export const hashEmail = (email: string): string =>
  createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

/**
 * Hex SHA-256 of an email's canonical address (plus tag dropped, and for
 * Gmail the dots), as the identity provider sends `emailCanonicalSha256`. The
 * canonical form is the shared helper's, so both sides hash it alike
 */
export const hashCanonicalEmail = (email: string): string =>
  hashEmail(canonicalReferralEmail(email));
