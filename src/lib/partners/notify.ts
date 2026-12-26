/**
 * Sending the Partners module's emails through the workspace's own Herald:
 * the owner's monthly digest and a partner's statement with each payment.
 * Mail goes from the workspace's email (Settings), which must be on a domain
 * verified in its Herald; without that nothing is sent. Nothing ever goes to
 * a partner before they signed the partner agreement, and no email holds
 * buyer data
 */

import { sql } from "drizzle-orm";

import { heraldCredentials } from "lib/emailCampaigns";
import { sendEmail, verifiedDomains } from "lib/herald/client";
import { personLegalNameSql } from "lib/people/legalName";
import { localDay } from "lib/time/localDay";
import { codeAlerts } from "./codes";
import { brandName, ownerDigest, payoutStatement } from "./emails";
import { partnerImportStatus } from "./importStatus";
import { partnerStatements } from "./payouts";
import { toCents } from "./store";
import { form1099ThresholdCents } from "./taxForms";

import type { dbPool } from "lib/db/db";
import type { HeraldEmail } from "lib/herald/client";
import type { DigestFacts, SaleChannel, StatementFacts } from "./emails";

/** The database, with its pool for plain queries */
type Db = typeof dbPool;

/** Sends one email; tests pass their own */
export type Send = (apiKey: string, email: HeraldEmail) => Promise<unknown>;

/** A workspace's sender: its Herald key, and its own address and name */
export interface Sender {
  apiKey: string;
  address: string;
  name: string;
}

const rowsOf = async (db: Db, query: ReturnType<typeof sql>) =>
  (await db.execute(query)).rows as Record<string, unknown>[];

/**
 * The workspace's sender, or null (with the reason logged) when it has no
 * Herald connection, no email in Settings, or that email's domain is not
 * verified in its Herald. `override` sends from another address of the
 * workspace (a program's partner sender) under the same checks
 */
export const workspaceSender = async (
  db: Db,
  organizationId: string,
  override?: string | null,
): Promise<Sender | null> => {
  const [settings] = await rowsOf(
    db,
    sql`SELECT email, company_name FROM organization_settings WHERE organization_id = ${organizationId}`,
  );
  const address =
    override?.trim() ||
    (typeof settings?.email === "string" ? settings.email : "");
  const credentials = await heraldCredentials(db, organizationId);

  if (!credentials || !address) {
    console.warn(
      `[partners] ${organizationId}: no Herald connection or workspace email, partner emails not sent`,
    );
    return null;
  }

  const domain = address.split("@")[1]?.toLowerCase() ?? "";
  const domains = (await verifiedDomains(credentials.apiKey)).map((d) =>
    d.toLowerCase(),
  );
  if (!domains.includes(domain)) {
    console.warn(
      `[partners] ${organizationId}: the workspace email's domain is not verified in Herald, partner emails not sent`,
    );
    return null;
  }

  return {
    apiKey: credentials.apiKey,
    address,
    // The brand, not the legal entity: "MatterForge LLC" sends as "MatterForge"
    name:
      typeof settings?.company_name === "string"
        ? brandName(settings.company_name)
        : "",
  };
};

/** An address with the workspace's name, e.g. "MatterForge" <hello@example.com> */
export const fromOf = (sender: Sender) =>
  sender.name
    ? `"${sender.name.replaceAll('"', "")}" <${sender.address}>`
    : sender.address;

/**
 * Days added to the hold when asking for an export to re-import, so a refund
 * made just after a sale's hold was checked is still caught
 */
const REIMPORT_MARGIN_DAYS = 15;

const addDays = (isoDate: string, days: number) =>
  new Date(Date.parse(`${isoDate}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);

/** The facts of a workspace's digest as of a day */
const digestFacts = async (
  db: Db,
  organizationId: string,
  day: string,
): Promise<DigestFacts> => {
  const programs = await rowsOf(
    db,
    sql`SELECT id, currency, hold_days, halo_store_id FROM partner_program WHERE organization_id = ${organizationId} ORDER BY created_at`,
  );
  const partners = await rowsOf(
    db,
    sql`SELECT p.id, p.status, p.agreement_signed_on, p.tax_form_status,
               coalesce(nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''), co.name, '') AS name
          FROM partner p
          LEFT JOIN person pe ON pe.id = p.person_id
          LEFT JOIN company co ON co.id = p.company_id
         WHERE p.organization_id = ${organizationId}
         ORDER BY name`,
  );
  const byId = new Map(partners.map((p) => [String(p.id), p]));

  const due: DigestFacts["due"] = [];
  let reviewCount = 0;
  let longestPendingHold: number | null = null;
  for (const program of programs)
    for (const s of await partnerStatements(
      db,
      organizationId,
      String(program.id),
      day,
    )) {
      reviewCount += s.reviewCount;
      // Halo reports its own refunds, so its program needs no Etsy export
      if (s.pendingCount > 0 && !program.halo_store_id)
        longestPendingHold = Math.max(
          longestPendingHold ?? 0,
          Number(program.hold_days),
        );
      const partner = byId.get(s.partnerId);
      // Removed partners are still paid for sales before they ended
      if (s.payNow)
        due.push({
          name: s.partnerName,
          owedCents: toCents(s.owed),
          agreementSigned: !!partner?.agreement_signed_on,
          taxFormReceived: partner?.tax_form_status === "received",
          final: s.finalPayment,
        });
    }

  const unsentStatements = await rowsOf(
    db,
    sql`SELECT coalesce(nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''), co.name, '') AS name,
               po.paid_on::text AS paid_on, po.amount
          FROM payout po
          JOIN partner p ON p.id = po.partner_id
          LEFT JOIN person pe ON pe.id = p.person_id
          LEFT JOIN company co ON co.id = p.company_id
         WHERE po.organization_id = ${organizationId}
           AND po.origin = 'mantle'
           AND po.voided_at IS NULL
           AND po.statement_sent_at IS NULL
         ORDER BY po.paid_on, name`,
  );

  const query = async (text: string, values: unknown[]) =>
    (await db.$client.query(text, values)).rows as Record<string, unknown>[];
  const alerts = await codeAlerts(query, organizationId, day);
  const imports = await partnerImportStatus(query, organizationId);

  // In January, last year's payments for 1099-NEC, at that year's threshold:
  // cash paid plus the retail value of what partners were given instead, per
  // person (or company) across the workspace's programs
  let taxForms: DigestFacts["taxForms"] = null;
  if (day.slice(5, 7) === "01") {
    const year = Number(day.slice(0, 4)) - 1;
    const thresholdCents = form1099ThresholdCents(year);
    const paid = await rowsOf(
      db,
      sql`WITH paid AS (
            SELECT po.partner_id, po.amount AS cash, 0::numeric AS non_cash
              FROM payout po
             WHERE po.organization_id = ${organizationId}
               AND po.voided_at IS NULL
               AND po.paid_on >= make_date(${year}::int, 1, 1)
               AND po.paid_on < make_date(${year}::int + 1, 1, 1)
            UNION ALL
            SELECT ni.partner_id, 0::numeric, ni.retail_value
              FROM partner_non_cash_item ni
             WHERE ni.organization_id = ${organizationId}
               AND ni.given_on >= make_date(${year}::int, 1, 1)
               AND ni.given_on < make_date(${year}::int + 1, 1, 1)
          )
          SELECT min(coalesce(${personLegalNameSql}, co.name, '')) AS name,
                 sum(paid.cash) AS cash,
                 sum(paid.non_cash) AS non_cash
            FROM paid
            JOIN partner p ON p.id = paid.partner_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
           WHERE p.organization_id = ${organizationId}
           GROUP BY coalesce(p.person_id, p.company_id)
          HAVING sum(paid.cash + paid.non_cash) >= ${thresholdCents / 100}
           ORDER BY 1`,
    );
    taxForms = {
      year,
      thresholdCents,
      partners: paid.map((row) => {
        const cashCents = toCents(String(row.cash));
        const nonCashCents = toCents(String(row.non_cash));
        return {
          name: String(row.name),
          paidCents: cashCents + nonCashCents,
          nonCashCents,
        };
      }),
    };
  }

  return {
    day,
    currency: String(programs[0]?.currency ?? "USD"),
    due,
    unsigned: partners
      .filter((p) => p.status !== "removed" && !p.agreement_signed_on)
      .map((p) => String(p.name)),
    reviewCount,
    unimportedCouponOrders: imports.unimportedCouponOrders,
    lastImportedOrderOn: imports.lastImportedOrderOn,
    couponsToTurnOff: alerts.couponsToTurnOff,
    codesUsedAfterEnd: alerts.codesUsedAfterEnd,
    unsentStatements: unsentStatements.map((row) => ({
      name: String(row.name),
      paidOn: String(row.paid_on),
      amountCents: toCents(String(row.amount)),
    })),
    reimportFrom:
      longestPendingHold === null
        ? null
        : addDays(day, -(longestPendingHold + REIMPORT_MARGIN_DAYS)),
    taxForms,
  };
};

/** The first days of a month the digest may go out on, so a restart on the 1st still sends it */
const DIGEST_DAYS = 3;

/**
 * Send a workspace with Partners on its monthly digest, once a month in the
 * first days of the month, by `day` (its today, in its time zone). Its month
 * is claimed before sending (so replicas never send twice) and released if
 * sending fails; a month with nothing to say is claimed and skipped. Returns
 * whether it was sent
 */
export const sendOwnerDigest = async (
  db: Db,
  organizationId: string,
  day: string,
  send: Send = sendEmail,
): Promise<boolean> => {
  if (Number(day.slice(8, 10)) > DIGEST_DAYS) return false;

  const claimed = await rowsOf(
    db,
    sql`UPDATE partner_program AS p SET last_digest_on = ${day}::date
          FROM (SELECT id, last_digest_on FROM partner_program WHERE organization_id = ${organizationId}) AS before
         WHERE p.id = before.id
           AND (p.last_digest_on IS NULL OR p.last_digest_on < date_trunc('month', ${day}::date))
     RETURNING p.id, before.last_digest_on::text AS previous`,
  );
  if (!claimed.length) return false;

  try {
    const sender = await workspaceSender(db, organizationId);
    const email = sender
      ? ownerDigest(
          await digestFacts(db, organizationId, day),
          sender.name || "your workspace",
        )
      : null;

    if (sender && email) {
      await send(sender.apiKey, {
        to: sender.address,
        from: fromOf(sender),
        ...email,
      });
      return true;
    }
  } catch (err) {
    for (const row of claimed)
      await db.execute(
        sql`UPDATE partner_program SET last_digest_on = ${row.previous ?? null}::date WHERE id = ${String(row.id)}`,
      );
    console.warn(
      `[partners] ${organizationId}: monthly digest failed (${err instanceof Error ? err.message : "unknown error"})`,
    );
  }

  return false;
};

/**
 * Send each workspace with Partners on its monthly digest (see
 * sendOwnerDigest), on `day`, or on each workspace's own today (in its time
 * zone) when omitted. Returns how many were sent
 */
export const sendOwnerDigests = async (
  db: Db,
  day?: string,
  send: Send = sendEmail,
): Promise<number> => {
  const workspaces = await rowsOf(
    db,
    sql`SELECT DISTINCT p.organization_id, s.timezone
          FROM partner_program p
          JOIN organization_settings s ON s.organization_id = p.organization_id
         WHERE 'partners' = ANY (s.enabled_modules)`,
  );
  let sent = 0;

  for (const { organization_id, timezone } of workspaces) {
    const today =
      day ?? localDay(typeof timezone === "string" ? timezone : null);
    if (await sendOwnerDigest(db, String(organization_id), today, send)) sent++;
  }

  return sent;
};

/**
 * The lines of a payment's statement: the commissions it paid, and the paid
 * commissions reversed (refunds, chargebacks) after the partner's previous
 * payment and by the time this one was recorded, which its amount nets. Each reversal falls
 * between exactly one pair of payments, so it is taken off one statement
 * only, and covered less taken off is what the payment sent
 */
export const payoutStatementLines = async (
  db: Db,
  payoutId: string,
): Promise<Pick<StatementFacts, "orders" | "clawbacks">> => {
  const orders = await rowsOf(
    db,
    sql`SELECT v.occurred_on::text AS occurred_on, v.external_order_id, v.channel, v.base_amount, c.rate, c.amount
          FROM commission c JOIN conversion v ON v.id = c.conversion_id
         WHERE c.payout_id = ${payoutId} AND c.status = 'paid'
         ORDER BY v.occurred_on, v.external_order_id`,
  );
  const clawbacks = await rowsOf(
    db,
    sql`WITH this AS (SELECT id, partner_id, created_at FROM payout WHERE id = ${payoutId})
        SELECT v.occurred_on::text AS occurred_on, v.external_order_id, v.channel, c.amount, c.reversal_reason
          FROM this, commission c
          JOIN conversion v ON v.id = c.conversion_id
          JOIN payout earlier ON earlier.id = c.payout_id
         WHERE c.partner_id = this.partner_id
           AND c.status = 'reversed'
           AND earlier.voided_at IS NULL
           AND earlier.id <> this.id
           AND c.reversed_at <= this.created_at
           AND c.reversed_at > coalesce(
             (SELECT max(p.created_at) FROM payout p
               WHERE p.partner_id = this.partner_id
                 AND p.voided_at IS NULL AND p.id <> this.id
                 AND p.created_at < this.created_at),
             '-infinity')
         ORDER BY v.occurred_on, v.external_order_id`,
  );

  return {
    orders: orders.map((o) => ({
      occurredOn: String(o.occurred_on),
      orderNumber: String(o.external_order_id),
      channel: o.channel as SaleChannel,
      saleCents: toCents(String(o.base_amount)),
      rate: Number(o.rate),
      commissionCents: toCents(String(o.amount)),
    })),
    clawbacks: clawbacks.map((c) => ({
      occurredOn: String(c.occurred_on),
      orderNumber: String(c.external_order_id),
      channel: c.channel as SaleChannel,
      commissionCents: toCents(String(c.amount)),
      reason:
        c.reversal_reason === "chargeback" || c.reversal_reason === "refund"
          ? c.reversal_reason
          : "other",
    })),
  };
};

/** Whether a payment's statement was sent, or why not */
type StatementOutcome =
  | "sent"
  | "voided"
  | "unsigned"
  | "no_email"
  | "no_sender"
  | "failed";

/**
 * Email a partner the statement of a payment: the orders (or subscription
 * invoices) it covers and any refunds or chargebacks taken off it
 * (payoutStatementLines). Only when they signed
 * the partner agreement and their contact has an email. Once sent, the
 * payment records when, so one not sent shows in the owner's digest and can
 * be sent again. Never throws; returns whether it was sent, or why not
 */
export const sendPayoutStatement = async (
  db: Db,
  organizationId: string,
  payoutId: string,
  send: Send = sendEmail,
): Promise<StatementOutcome> => {
  try {
    const [payout] = await rowsOf(
      db,
      sql`SELECT po.id, po.partner_id, po.amount, po.currency, po.paid_on::text AS paid_on,
                 po.method, po.reference, p.agreement_signed_on,
                 prog.partner_sender_email,
                 coalesce(nullif(trim(concat_ws(' ', pe.first_name, pe.last_name)), ''), co.name, '') AS name,
                 coalesce(pe.emails[1], co.email) AS email
            FROM payout po
            JOIN partner p ON p.id = po.partner_id
            JOIN partner_program prog ON prog.id = p.program_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
           WHERE po.id = ${payoutId} AND po.organization_id = ${organizationId}
             AND po.voided_at IS NULL`,
    );
    if (!payout) return "voided";
    // Nothing reaches a partner before their agreement is signed
    if (!payout.agreement_signed_on) return "unsigned";
    if (!payout.email) return "no_email";

    const sender = await workspaceSender(
      db,
      organizationId,
      payout.partner_sender_email as string | null,
    );
    if (!sender) return "no_sender";

    const { orders, clawbacks } = await payoutStatementLines(db, payoutId);

    const email = payoutStatement({
      partnerName: String(payout.name),
      workspaceName: sender.name || "Your partner program",
      currency: String(payout.currency),
      paidOn: String(payout.paid_on),
      amountCents: toCents(String(payout.amount)),
      method: (payout.method as string | null) ?? null,
      reference: (payout.reference as string | null) ?? null,
      orders,
      clawbacks,
    });

    await send(sender.apiKey, {
      to: String(payout.email),
      from: fromOf(sender),
      replyTo: sender.address,
      ...email,
    });
    // Sent either way; failing to record it only lists it as unsent
    await db
      .execute(
        sql`UPDATE payout SET statement_sent_at = now(), updated_at = now() WHERE id = ${payoutId}`,
      )
      .catch(() => {});
    return "sent";
  } catch (err) {
    console.warn(
      `[partners] ${organizationId}: payment statement not sent (${err instanceof Error ? err.message : "unknown error"})`,
    );
    return "failed";
  }
};
