/**
 * The partner dashboard's data and sign-in. A partner signs in on their
 * company's own address with an Omni account on the address on file (or a code
 * emailed to it), and sees only their own record: every read here starts from the partner their
 * session names. Nothing holds buyer data
 */

import { createHmac, randomBytes, randomInt } from "node:crypto";

import { sql } from "drizzle-orm";

import { API_KEY_PEPPER } from "lib/config/env.config";
import { sendEmail } from "lib/herald/client";
import { fromOf, workspaceSender } from "./notify";
import { PARTNER_EMAIL, comparableEmail } from "./partnerEmail";
import { partnerStatements } from "./payouts";

import type { dbPool } from "lib/db/db";
import type { PayoutStatementLines } from "lib/db/schema";
import type { Send, Sender } from "./notify";
import type { PartnerStatement } from "./payouts";

type Db = typeof dbPool;

const CODE_MINUTES = 10;
/** Wrong guesses one emailed code takes */
const MAX_ATTEMPTS = 5;
/** Codes one partner can ask for in an hour */
const MAX_CODES_PER_HOUR = 5;
export const SESSION_DAYS = 30;
/** Sales listed on the dashboard, newest first */
const SALES_SHOWN = 100;

const rowsOf = async (db: Db, query: ReturnType<typeof sql>) =>
  (await db.execute(query)).rows as Record<string, unknown>[];

const hash = (purpose: string, value: string) => {
  if (!API_KEY_PEPPER) throw new Error("API_KEY_PEPPER is not set");
  return createHmac("sha256", API_KEY_PEPPER)
    .update(`${purpose}:${value}`)
    .digest("hex");
};

/** Partners who can open a dashboard: in the program, with Partners on */
const CAN_SIGN_IN = sql.raw(
  `p.status IN ('approved', 'paused', 'removed')
   AND EXISTS (SELECT 1 FROM organization_settings s
                WHERE s.organization_id = p.organization_id
                  AND 'partners' = ANY (s.enabled_modules))`,
);

/** The partner of a program with this address, one still in it first */
const partnerByEmail = (programId: string, address: string) =>
  sql`SELECT p.id, p.organization_id, prog.partner_sender_email
        FROM partner p
        JOIN partner_program prog ON prog.id = p.program_id
        LEFT JOIN person pe ON pe.id = p.person_id
        LEFT JOIN company co ON co.id = p.company_id
       WHERE p.program_id = ${programId}
         AND ${PARTNER_EMAIL} = ${address}
         AND ${CAN_SIGN_IN}
       ORDER BY (p.status = 'removed'), p.created_at
       LIMIT 1`;

/** Open a session and return its token, of which only a hash is stored */
const startSession = async (
  db: Pick<Db, "execute">,
  organizationId: string,
  partnerId: string,
): Promise<string> => {
  const token = randomBytes(32).toString("base64url");
  await db.execute(
    sql`INSERT INTO partner_portal_session (organization_id, partner_id, token_hash, expires_at)
        VALUES (${organizationId}, ${partnerId}, ${hash("session", token)},
                now() + make_interval(days => ${SESSION_DAYS}))`,
  );
  return token;
};

interface PortalDeps {
  send?: Send;
  senderFor?: (
    db: Db,
    organizationId: string,
    address: string | null,
  ) => Promise<Sender | null>;
}

/**
 * Email a sign-in code to the partner of a program with this address. Never
 * says whether there is one: callers answer the same either way
 */
export const requestSignInCode = async (
  db: Db,
  programId: string,
  email: string,
  { send = sendEmail, senderFor = workspaceSender }: PortalDeps = {},
): Promise<void> => {
  const address = email.trim().toLowerCase();
  if (!address || address.length > 254) return;

  const [partner] = await rowsOf(db, partnerByEmail(programId, address));
  if (!partner) return;

  const partnerId = String(partner.id);
  const organizationId = String(partner.organization_id);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");

  // Serialized per partner, so parallel asks cannot pass the hourly limit
  const issued = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM partner WHERE id = ${partnerId} FOR UPDATE`,
    );
    const [recent] = (
      await tx.execute(
        sql`SELECT count(*)::int AS n FROM partner_portal_code
             WHERE partner_id = ${partnerId} AND created_at > now() - interval '1 hour'`,
      )
    ).rows as { n: number }[];
    if ((recent?.n ?? 0) >= MAX_CODES_PER_HOUR) return false;

    // Old codes and sessions go as new ones are made
    await tx.execute(
      sql`DELETE FROM partner_portal_code WHERE partner_id = ${partnerId} AND created_at < now() - interval '1 day'`,
    );
    await tx.execute(
      sql`DELETE FROM partner_portal_session WHERE partner_id = ${partnerId} AND expires_at < now()`,
    );
    await tx.execute(
      sql`INSERT INTO partner_portal_code (organization_id, partner_id, code_hash, expires_at)
          VALUES (${organizationId}, ${partnerId}, ${hash("code", `${partnerId}:${code}`)},
                  now() + make_interval(mins => ${CODE_MINUTES}))`,
    );
    return true;
  });
  if (!issued) return;

  const sender = await senderFor(
    db,
    organizationId,
    (partner.partner_sender_email as string | null) ?? null,
  );
  if (!sender) return;

  const brand = sender.name || "Partner";
  await send(sender.apiKey, {
    to: address,
    from: fromOf(sender),
    replyTo: sender.address,
    subject: `${code} is your ${brand} partner sign-in code`,
    html: `<p>Your sign-in code is <strong>${code}</strong>. It works for ${CODE_MINUTES} minutes.</p><p>If you didn't ask for it, you can ignore this email.</p>`,
    text: `Your sign-in code is ${code}. It works for ${CODE_MINUTES} minutes.\n\nIf you didn't ask for it, you can ignore this email.`,
  });
};

/** Trade an emailed code for a session token, or null when it is not right */
export const signInWithCode = async (
  db: Db,
  programId: string,
  email: string,
  code: string,
): Promise<string | null> => {
  const address = email.trim().toLowerCase();
  const digits = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(digits)) return null;

  return db.transaction(async (tx) => {
    // The newest code only: asking again replaces the one before
    const [row] = (
      await tx.execute(
        sql`SELECT c.id, c.code_hash, c.partner_id, c.organization_id,
                   (c.used_at IS NULL AND c.expires_at > now()
                    AND c.attempts < ${MAX_ATTEMPTS}) AS usable
              FROM partner_portal_code c
              JOIN partner p ON p.id = c.partner_id
              LEFT JOIN person pe ON pe.id = p.person_id
              LEFT JOIN company co ON co.id = p.company_id
             WHERE p.program_id = ${programId}
               AND ${PARTNER_EMAIL} = ${address}
               AND ${CAN_SIGN_IN}
             ORDER BY c.created_at DESC
             LIMIT 1
               FOR UPDATE OF c`,
      )
    ).rows as Record<string, unknown>[];
    if (!row?.usable) return null;

    const partnerId = String(row.partner_id);
    if (hash("code", `${partnerId}:${digits}`) !== row.code_hash) {
      await tx.execute(
        sql`UPDATE partner_portal_code SET attempts = attempts + 1 WHERE id = ${String(row.id)}`,
      );
      return null;
    }

    await tx.execute(
      sql`UPDATE partner_portal_code SET used_at = now() WHERE id = ${String(row.id)}`,
    );
    return startSession(tx, String(row.organization_id), partnerId);
  });
};

/**
 * Sign in the partner of a program who holds an address, or null when nobody
 * there does. The caller must have proof that the person controls it
 */
export const signInWithProvenEmail = async (
  db: Db,
  programId: string,
  email: string,
): Promise<string | null> => {
  const address = comparableEmail(email);
  if (!address) return null;

  const [partner] = await rowsOf(db, partnerByEmail(programId, address));
  if (!partner) return null;

  const partnerId = String(partner.id);
  await db.execute(
    sql`DELETE FROM partner_portal_session WHERE partner_id = ${partnerId} AND expires_at < now()`,
  );
  return startSession(db, String(partner.organization_id), partnerId);
};

/** The partner a session token names in this program, or null */
export const sessionPartner = async (
  db: Db,
  programId: string,
  token: string | null,
): Promise<string | null> => {
  if (!token || token.length > 100) return null;
  const [row] = await rowsOf(
    db,
    sql`SELECT p.id FROM partner_portal_session ps
          JOIN partner p ON p.id = ps.partner_id
         WHERE ps.token_hash = ${hash("session", token)}
           AND ps.expires_at > now()
           AND p.program_id = ${programId}
           AND ${CAN_SIGN_IN}`,
  );

  return row ? String(row.id) : null;
};

/** End a session */
export const signOutPartner = async (db: Db, token: string): Promise<void> => {
  await db.execute(
    sql`DELETE FROM partner_portal_session WHERE token_hash = ${hash("session", token)}`,
  );
};

export interface PortalSale {
  day: string;
  orderId: string;
  code: string;
  amount: string;
  /** Null while a sale is under review or does not count */
  commission: string | null;
  status: "on_hold" | "approved" | "paid" | "review" | "not_counted";
  holdUntil: string | null;
}

export interface PortalPayment {
  id: string;
  paidOn: string;
  amount: string;
  method: string | null;
  reference: string | null;
  lines: PayoutStatementLines | null;
}

export interface PortalData {
  status: string;
  currency: string;
  etsy: boolean;
  /** Etsy sales are recorded up to this day */
  salesThrough: string | null;
  statement: PartnerStatement | null;
  sales: PortalSale[];
  payments: PortalPayment[];
  codes: { code: string; state: "live" | "pending" | "off" }[];
  codeRequest: { code: string; status: string } | null;
  agreement: { text: string; signedOn: string | null } | null;
}

/** Everything one partner's dashboard shows besides their guide */
export const loadPortal = async (
  db: Db,
  partnerId: string,
): Promise<PortalData | null> => {
  const [partner] = await rowsOf(
    db,
    sql`SELECT p.organization_id, p.program_id, p.status, p.agreement_text,
               p.agreement_signed_on::text AS signed_on, prog.currency,
               nullif(trim(prog.etsy_shop), '') IS NOT NULL AS etsy,
               prog.last_imported_order_on::text AS sales_through
          FROM partner p JOIN partner_program prog ON prog.id = p.program_id
         WHERE p.id = ${partnerId}`,
  );
  if (!partner) return null;

  const [statements, sales, payments, codes, requests] = await Promise.all([
    partnerStatements(
      db,
      String(partner.organization_id),
      String(partner.program_id),
    ),
    rowsOf(
      db,
      sql`SELECT c.occurred_on::text AS day, c.external_order_id, c.code, c.state,
                 c.base_amount::text AS amount, m.amount::text AS commission,
                 m.status, m.hold_until::text AS hold_until
            FROM conversion c
            LEFT JOIN commission m ON m.conversion_id = c.id AND m.status <> 'reversed'
           WHERE c.partner_id = ${partnerId}
           ORDER BY c.occurred_on DESC, c.created_at DESC
           LIMIT ${SALES_SHOWN}`,
    ),
    rowsOf(
      db,
      sql`SELECT id, paid_on::text AS paid_on, amount::text AS amount, method,
                 reference, statement_lines
            FROM payout
           WHERE partner_id = ${partnerId} AND voided_at IS NULL
           ORDER BY paid_on DESC, created_at DESC`,
    ),
    rowsOf(
      db,
      sql`SELECT code, active, etsy_coupon_pending FROM referral_code
           WHERE partner_id = ${partnerId} ORDER BY created_at DESC, code`,
    ),
    rowsOf(
      db,
      sql`SELECT code, status FROM partner_code_request
           WHERE partner_id = ${partnerId} ORDER BY created_at DESC LIMIT 1`,
    ),
  ]);

  const nullable = (value: unknown) =>
    typeof value === "string" && value ? value : null;
  const request = requests[0];

  return {
    status: String(partner.status),
    currency: String(partner.currency),
    etsy: partner.etsy === true,
    salesThrough: nullable(partner.sales_through),
    statement: statements.find((s) => s.partnerId === partnerId) ?? null,
    sales: sales.map((row) => ({
      day: String(row.day),
      orderId: String(row.external_order_id),
      code: String(row.code),
      amount: String(row.amount),
      commission: row.state === "counted" ? nullable(row.commission) : null,
      status:
        row.state === "review"
          ? "review"
          : row.state === "excluded"
            ? "not_counted"
            : row.status === "paid"
              ? "paid"
              : row.status === "approved"
                ? "approved"
                : row.status === "pending"
                  ? "on_hold"
                  : "not_counted",
      holdUntil: nullable(row.hold_until),
    })),
    payments: payments.map((row) => ({
      id: String(row.id),
      paidOn: String(row.paid_on),
      amount: String(row.amount),
      method: nullable(row.method),
      reference: nullable(row.reference),
      lines: (row.statement_lines as PayoutStatementLines | null) ?? null,
    })),
    codes: codes.map((row) => ({
      code: String(row.code),
      state: !row.active ? "off" : row.etsy_coupon_pending ? "pending" : "live",
    })),
    codeRequest: request
      ? { code: String(request.code), status: String(request.status) }
      : null,
    agreement: nullable(partner.agreement_text)
      ? {
          text: String(partner.agreement_text),
          signedOn: nullable(partner.signed_on),
        }
      : null,
  };
};
