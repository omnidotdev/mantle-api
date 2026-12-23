/**
 * Referral code lifecycle. A code orders used stays with its partner for
 * good, so a buyer's code never credits someone else. Etsy has no coupon API,
 * so a code Mantle made is listed until the owner confirms its Etsy coupon is
 * live, a code that stopped earning is listed until the owner confirms its
 * Etsy coupon is off, and orders that still used it are listed per code
 */

import { localDay } from "lib/time/localDay";
import { workspaceTimeZoneVia } from "lib/time/workspaceTimeZone";

/** Runs one statement and returns its rows */
export type CodeQuery = (
  text: string,
  values: unknown[],
) => Promise<readonly Record<string, unknown>[]>;

/**
 * Why a code cannot be given to this partner, or null when it can. A code
 * any partner already holds is taken; one orders used (even after its code
 * was deleted) stays reserved for the partner who earned them
 */
export const codeUnavailableReason = async (
  query: CodeQuery,
  organizationId: string,
  code: string,
  partnerId: string,
): Promise<string | null> => {
  const [held] = await query(
    `SELECT rc.partner_id,
            EXISTS (SELECT 1 FROM conversion v WHERE v.referral_code_id = rc.id) AS used
       FROM referral_code rc
      WHERE rc.organization_id = $1 AND rc.code = $2`,
    [organizationId, code],
  );

  if (held)
    return held.used
      ? `${code} was used by orders, so it stays with the partner who earned them, even switched off. Choose another code`
      : held.partner_id === partnerId
        ? `This partner already has ${code}`
        : `${code} is already another partner's code. Choose another code`;

  const [reserved] = await query(
    `SELECT 1 FROM conversion
      WHERE organization_id = $1 AND upper(code) = $2 AND partner_id <> $3
      LIMIT 1`,
    [organizationId, code, partnerId],
  );

  return reserved
    ? `${code} was used by orders, so it stays with the partner who earned them. Choose another code`
    : null;
};

/**
 * Why a code cannot be deleted, or null when it can: a code orders used is
 * kept to credit them, and can be switched off instead
 */
export const codeUndeletableReason = async (
  query: CodeQuery,
  referralCodeId: string,
): Promise<string | null> => {
  const [row] = await query(
    `SELECT rc.code, count(v.id)::int AS orders
       FROM referral_code rc
       LEFT JOIN conversion v
         ON v.referral_code_id = rc.id
         OR (v.partner_id = rc.partner_id AND upper(v.code) = rc.code)
      WHERE rc.id = $1
      GROUP BY rc.code`,
    [referralCodeId],
  );

  if (!row?.orders) return null;

  const orders = Number(row.orders);

  return `${row.code} was used by ${orders} ${orders === 1 ? "order" : "orders"}, so it is kept to credit them. Switch it off instead`;
};

/** Why an Etsy coupon should be turned off */
type TurnOffReason =
  | "code_off"
  | "partner_paused"
  | "partner_removed"
  | "partner_ended";

/** Where a code is created and turned off by hand */
type CodeChannel = "etsy" | "halo";

/**
 * An Etsy coupon (or Halo discount code) whose code stopped earning, not yet
 * confirmed off
 */
interface CouponToTurnOff {
  referralCodeId: string;
  code: string;
  channel: CodeChannel;
  partnerId: string;
  partnerName: string;
  reason: TurnOffReason;
}

/** A code orders used after it stopped earning */
interface CodeUsedAfterEnd {
  referralCodeId: string;
  code: string;
  channel: CodeChannel;
  partnerId: string;
  partnerName: string;
  orders: number;
  /** YYYY-MM-DD of the latest such order */
  latestOn: string;
}

/**
 * A code Mantle made for an Etsy (or Halo) program, not yet confirmed live
 * there
 */
interface CouponToCreate {
  referralCodeId: string;
  code: string;
  channel: CodeChannel;
  partnerId: string;
  partnerName: string;
}

export interface CodeAlerts {
  couponsToCreate: CouponToCreate[];
  couponsToTurnOff: CouponToTurnOff[];
  codesUsedAfterEnd: CodeUsedAfterEnd[];
}

const PARTNER_NAME = `coalesce(
  nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''),
  co.name,
  ''
)`;

/**
 * A workspace's Etsy coupons to turn off (their code switched off, or its
 * partner paused, removed or past their end date, and the owner has not
 * confirmed the coupon off), and its codes orders used after they stopped
 * earning, each by code, until the coupon is confirmed off (and again if
 * orders used it on or after that day). Days are the workspace's, in its time
 * zone; `day` is its today when omitted. Never holds buyer data
 */
export const codeAlerts = async (
  query: CodeQuery,
  organizationId: string,
  day?: string,
): Promise<CodeAlerts> => {
  const timeZone = await workspaceTimeZoneVia(query, organizationId);
  const today = day ?? localDay(timeZone);

  const toCreate = await query(
    `SELECT rc.id, rc.code, rc.channel, p.id AS partner_id, ${PARTNER_NAME} AS partner_name
       FROM referral_code rc
       JOIN partner p ON p.id = rc.partner_id
       LEFT JOIN person pe ON pe.id = p.person_id
       LEFT JOIN company co ON co.id = p.company_id
      WHERE rc.organization_id = $1
        AND rc.channel IN ('etsy', 'halo')
        AND rc.etsy_coupon_pending
        AND rc.active
        AND p.status NOT IN ('paused', 'removed')
      ORDER BY rc.created_at, rc.code`,
    [organizationId],
  );

  const turnOff = await query(
    `SELECT rc.id, rc.code, rc.channel, p.id AS partner_id, ${PARTNER_NAME} AS partner_name,
            CASE
              WHEN NOT rc.active THEN 'code_off'
              WHEN p.status = 'removed' THEN 'partner_removed'
              WHEN p.status = 'paused' THEN 'partner_paused'
              ELSE 'partner_ended'
            END AS reason
       FROM referral_code rc
       JOIN partner p ON p.id = rc.partner_id
       LEFT JOIN person pe ON pe.id = p.person_id
       LEFT JOIN company co ON co.id = p.company_id
      WHERE rc.organization_id = $1
        AND rc.channel IN ('etsy', 'halo')
        AND rc.etsy_coupon_off_at IS NULL
        AND (NOT rc.active
          OR p.status IN ('paused', 'removed')
          OR (p.ended_on IS NOT NULL AND p.ended_on < $2::date))
      ORDER BY rc.code`,
    [organizationId, today],
  );

  // Listed until the coupon is confirmed off, and again if orders used it
  // after that
  const late = await query(
    `SELECT rc.id, rc.code, rc.channel, p.id AS partner_id, ${PARTNER_NAME} AS partner_name,
            uses.orders, uses.latest_on
       FROM referral_code rc
       JOIN partner p ON p.id = rc.partner_id
       LEFT JOIN person pe ON pe.id = p.person_id
       LEFT JOIN company co ON co.id = p.company_id
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS orders, max(value) AS latest_on
           FROM jsonb_each_text(rc.late_uses)
       ) uses
      WHERE rc.organization_id = $1
        AND uses.orders > 0
        AND (rc.etsy_coupon_off_at IS NULL
          OR uses.latest_on >= (rc.etsy_coupon_off_at AT TIME ZONE $2::text)::date::text)
      ORDER BY uses.latest_on DESC, rc.code`,
    [organizationId, timeZone ?? "UTC"],
  );

  return {
    couponsToCreate: toCreate.map((row) => ({
      referralCodeId: String(row.id),
      code: String(row.code),
      channel: row.channel as CodeChannel,
      partnerId: String(row.partner_id),
      partnerName: String(row.partner_name),
    })),
    couponsToTurnOff: turnOff.map((row) => ({
      referralCodeId: String(row.id),
      code: String(row.code),
      channel: row.channel as CodeChannel,
      partnerId: String(row.partner_id),
      partnerName: String(row.partner_name),
      reason: row.reason as TurnOffReason,
    })),
    codesUsedAfterEnd: late.map((row) => ({
      referralCodeId: String(row.id),
      code: String(row.code),
      channel: row.channel as CodeChannel,
      partnerId: String(row.partner_id),
      partnerName: String(row.partner_name),
      orders: Number(row.orders),
      latestOn: String(row.latest_on),
    })),
  };
};
