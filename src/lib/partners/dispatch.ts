/**
 * Dispatch a partner: the one click that brings someone into a program. It
 * gives them a code named after them if they have none, sends their Signet
 * onboarding (the agreement and a W-9, which the owner then countersigns),
 * and sends their welcome email (their code and link) from the program's
 * partner sender through the workspace's Herald.
 *
 * Only ever run by an owner's explicit request. On an Etsy program a new code
 * must first be created in Etsy by hand (no coupon API): until the owner
 * confirms it is live, the dispatch is held and nothing is sent, so a partner
 * never gets a code that does not work yet. Confirming the code sends a held
 * dispatch only when the owner asks for it in the same request
 */

import { sql } from "drizzle-orm";

import { sendEmail } from "lib/herald/client";
import { legalName } from "lib/people/legalName";
import { askedCode, ensurePartnerCode, programChannel } from "./channelCodes";
import {
  DEFAULT_WELCOME_MESSAGE,
  DEFAULT_WELCOME_SUBJECT,
  brandName,
  formatMoney,
  missingWelcomeBlanks,
  welcomeEmail,
} from "./emails";
import { fromOf, workspaceSender } from "./notify";
import { sendPartnerOnboarding } from "./onboarding";
import { PartnerLedgerError, toCents } from "./store";

import type { dbPool } from "lib/db/db";
import type { SignetOwner } from "lib/signet/client";
import type { Send, Sender } from "./notify";

/** The database, with its pool for plain queries */
type Db = typeof dbPool;

/** Today as a UTC date (YYYY-MM-DD) */
const today = () => new Date().toISOString().slice(0, 10);

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

const rowsOf = async (db: Db, query: ReturnType<typeof sql>) =>
  (await db.execute(query)).rows as Record<string, unknown>[];

/** How a dispatch ended */
export interface DispatchResult {
  /** `sent`, or `held` until the partner's Etsy code is confirmed live */
  status: "sent" | "held";
  code: string;
  /** Sent the welcome email now */
  welcomeSent: boolean;
  /** Sent the Signet onboarding now */
  onboardingSent: boolean;
}

interface DispatchInput {
  organizationId: string;
  partnerId: string;
  /** The owner or admin who asked, as Signet and the welcome's sign-off name them */
  owner: Omit<SignetOwner, "organizationId">;
  /** The code to give them when they have none; one named after them otherwise */
  code?: string | null;
}

interface DispatchDeps {
  /** Sends the welcome; tests pass their own */
  send?: Send;
  /** Sends the onboarding; tests pass their own */
  sendOnboarding?: typeof sendPartnerOnboarding;
  /** Resolves the sender; tests pass their own */
  senderFor?: (
    db: Db,
    organizationId: string,
    address: string | null,
  ) => Promise<Sender | null>;
}

/** The partner and program facts a dispatch reads */
const loadPartner = async (db: Db, organizationId: string, partnerId: string) =>
  (
    await rowsOf(
      db,
      sql`SELECT p.id, p.status, p.agreement_signed_on, p.welcome_sent_on,
                 p.onboarding_document_id, p.tax_form_url,
                 pe.first_name, pe.middle_name, pe.last_name, co.name AS company,
                 nullif(trim(coalesce(pe.emails[1], co.email, '')), '') AS email,
                 prog.id AS program_id, prog.name AS program_name, prog.etsy_shop,
                 prog.buyer_discount_percent, prog.minimum_payout, prog.hold_days,
                 prog.currency, prog.partner_sender_email,
                 prog.welcome_subject, prog.welcome_message,
                 s.company_name,
                 (SELECT jsonb_build_object('rate', r.rate, 'levels', r.levels)
                    FROM commission_rule r
                   WHERE r.program_id = prog.id AND r.partner_id IS NULL
                   ORDER BY ${RULE_IN_FORCE_ORDER(sql`greatest(current_date, p.started_on)`)}
                   LIMIT 1) AS program_rule,
                 (SELECT CASE WHEN r.rate IS NOT NULL OR r.levels IS NOT NULL
                           THEN jsonb_build_object('rate', r.rate, 'levels', r.levels) END
                    FROM commission_rule r
                   WHERE r.partner_id = p.id
                     AND ${RULE_EFFECTIVE_ON} <= greatest(current_date, p.started_on)
                   ORDER BY ${RULE_EFFECTIVE_ON} DESC
                   LIMIT 1) AS partner_rule
            FROM partner p
            JOIN partner_program prog ON prog.id = p.program_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
            LEFT JOIN organization_settings s ON s.organization_id = p.organization_id
           WHERE p.id = ${partnerId} AND p.organization_id = ${organizationId}`,
    )
  )[0];

export type Rule = { rate?: string | number | null; levels?: unknown } | null;

/** A commission rule's first sale date, for SQL over `commission_rule r` */
const RULE_EFFECTIVE_ON = sql.raw(
  "coalesce(r.effective_on, (r.created_at at time zone 'UTC')::date)",
);

/**
 * Orders a scope's rules (`commission_rule r`) so the first is the one in
 * force on `day`, or the earliest when none is yet
 */
export const RULE_IN_FORCE_ORDER = (day: ReturnType<typeof sql>) =>
  sql`(${RULE_EFFECTIVE_ON} > ${day}), CASE WHEN ${RULE_EFFECTIVE_ON} <= ${day} THEN ${RULE_EFFECTIVE_ON} END DESC NULLS LAST, ${RULE_EFFECTIVE_ON}`;

/** A commission rule as the welcome states it, e.g. 10% or 10% and up */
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

/** The partner's onboarding is out for signing, or done */
const onboardingStarted = (partner: Record<string, unknown>) =>
  Boolean(partner.agreement_signed_on || partner.onboarding_document_id);

/**
 * Dispatch a partner (see the module comment). The caller has checked the
 * owner is an owner or admin of the workspace with Partners on. Refused for a
 * paused or removed partner, one with no email, one already dispatched, and
 * when the welcome or the onboarding cannot be sent as they stand (no
 * verified sender, blanks left). The onboarding goes first: if Signet refuses
 * it nothing is sent at all
 */
export const dispatchPartner = async (
  db: Db,
  input: DispatchInput,
  {
    send = sendEmail,
    sendOnboarding = sendPartnerOnboarding,
    senderFor = workspaceSender,
  }: DispatchDeps = {},
): Promise<DispatchResult> => {
  const { organizationId, partnerId } = input;
  const requestedCode = askedCode(input.code);

  const partner = await loadPartner(db, organizationId, partnerId);
  if (!partner) return refuse("Partner not found", "NOT_FOUND");
  if (partner.status === "removed" || partner.status === "paused")
    return refuse(
      `This partner is ${partner.status}. Bring them back before dispatching.`,
      "PARTNER_INACTIVE",
    );
  if (typeof partner.email !== "string")
    return refuse(
      "Add an email to their contact before dispatching.",
      "PARTNER_NO_EMAIL",
    );
  if (partner.welcome_sent_on && onboardingStarted(partner))
    return refuse(
      "They were already dispatched: the welcome and the agreement went out.",
      "ALREADY_DISPATCHED",
    );

  const email = partner.email;
  const fullName =
    legalName(
      partner.first_name as string | null,
      partner.middle_name as string | null,
      partner.last_name as string | null,
    ) ||
    (typeof partner.company === "string" ? partner.company : "") ||
    email;
  const firstName =
    (typeof partner.first_name === "string" && partner.first_name.trim()) ||
    fullName;

  // Their code, made now when they have none
  const code = await db.transaction((tx) =>
    ensurePartnerCode(tx, {
      organizationId,
      partnerId,
      name: fullName,
      email,
      channel: programChannel(partner),
      code: requestedCode,
    }),
  );

  // Check the welcome can go before anything is sent or held
  const brand =
    (typeof partner.company_name === "string" &&
      brandName(partner.company_name)) ||
    String(partner.program_name);
  const currency = String(partner.currency ?? "USD");
  const etsyShop =
    typeof partner.etsy_shop === "string" ? partner.etsy_shop.trim() : "";
  const values = {
    "[NAME]": firstName,
    "[FULL NAME]": fullName,
    "[CODE]": code.code,
    "[LINK]": etsyShop
      ? `https://${etsyShop.toLowerCase()}.etsy.com?coupon=${code.code}`
      : null,
    "[DISCOUNT]":
      partner.buyer_discount_percent == null
        ? null
        : `${Number(partner.buyer_discount_percent)}%`,
    "[RATE]": rateText(
      (partner.partner_rule as Rule) ?? (partner.program_rule as Rule),
    ),
    "[MINIMUM]": formatMoney(
      toCents(String(partner.minimum_payout ?? "0")),
      currency,
    ),
    "[HOLD DAYS]":
      partner.hold_days == null ? null : String(Number(partner.hold_days)),
    "[BRAND]": brand,
    "[SENDER]": input.owner.name?.trim() || brand,
  } as const;
  const template = {
    subject: (partner.welcome_subject as string | null) ?? null,
    message: (partner.welcome_message as string | null) ?? null,
  };
  const welcome = welcomeEmail(template, values);
  const missing = missingWelcomeBlanks(
    {
      subject: template.subject?.trim() || DEFAULT_WELCOME_SUBJECT,
      message: template.message?.trim() || DEFAULT_WELCOME_MESSAGE,
    },
    values,
  );
  if (!partner.welcome_sent_on && missing.length)
    return refuse(
      `The welcome email still has blanks with nothing to fill them (${missing.join(", ")}). Edit the program's welcome or add the missing details.`,
      "WELCOME_INCOMPLETE",
    );

  const sender = partner.welcome_sent_on
    ? null
    : await senderFor(
        db,
        organizationId,
        (partner.partner_sender_email as string | null) ?? null,
      );
  if (!partner.welcome_sent_on && !sender)
    return refuse(
      "Partner emails cannot be sent yet. Connect Herald and use a sender on a verified domain (the program's partner sender, or the workspace email).",
      "SENDER_UNAVAILABLE",
    );

  // Nothing goes out before their code works in Etsy
  if (code.pending) {
    await db.execute(
      sql`UPDATE partner SET dispatch_held_on = coalesce(dispatch_held_on, ${today()}::date),
                             updated_at = now()
           WHERE id = ${partnerId}`,
    );
    return {
      status: "held",
      code: code.code,
      welcomeSent: false,
      onboardingSent: false,
    };
  }

  // The onboarding first: Signet refusing it means nothing went out
  let onboardingSent = false;
  if (!onboardingStarted(partner)) {
    await sendOnboarding(db, {
      organizationId,
      partnerId,
      owner: input.owner,
    });
    onboardingSent = true;
  }

  let welcomeSent = false;
  if (!partner.welcome_sent_on && sender) {
    // Claim the welcome, so two clicks never send two
    const claimed = await db.execute(
      sql`UPDATE partner SET welcome_sent_on = ${today()}::date, updated_at = now()
           WHERE id = ${partnerId} AND welcome_sent_on IS NULL
       RETURNING id`,
    );
    if (claimed.rows.length) {
      try {
        await send(sender.apiKey, {
          to: email,
          from: fromOf(sender),
          replyTo: sender.address,
          ...welcome,
        });
        welcomeSent = true;
      } catch (err) {
        await db.execute(
          sql`UPDATE partner SET welcome_sent_on = NULL, updated_at = now()
               WHERE id = ${partnerId}`,
        );
        console.warn(
          `[partners] ${organizationId}: welcome email to partner ${partnerId} failed (${err instanceof Error ? err.message : "unknown error"})`,
        );
        return refuse(
          onboardingSent
            ? "The agreement went out, but the welcome email could not be sent. Try dispatching again to send it."
            : "The welcome email could not be sent. Try again in a few minutes.",
          "WELCOME_FAILED",
        );
      }
    }
  }

  await db.execute(
    sql`UPDATE partner SET dispatch_held_on = NULL, updated_at = now()
         WHERE id = ${partnerId} AND dispatch_held_on IS NOT NULL`,
  );

  return { status: "sent", code: code.code, welcomeSent, onboardingSent };
};

/**
 * Confirm a code's Etsy coupon is live. With `dispatch`, also send its
 * partner's held dispatch (the owner asked for it in this same request,
 * after seeing who it goes to). Returns the partner, and the dispatch when
 * one was sent
 */
export const confirmEtsyCoupon = async (
  db: Db,
  input: {
    organizationId: string;
    referralCodeId: string;
    dispatch: boolean;
    owner: Omit<SignetOwner, "organizationId"> | null;
  },
  deps: DispatchDeps = {},
): Promise<{ partnerId: string; dispatched: DispatchResult | null }> => {
  const [row] = await rowsOf(
    db,
    sql`UPDATE referral_code SET etsy_coupon_pending = false, updated_at = now()
         WHERE id = ${input.referralCodeId}
           AND organization_id = ${input.organizationId}
     RETURNING partner_id`,
  );
  if (!row) return refuse("Code not found", "NOT_FOUND");
  const partnerId = String(row.partner_id);

  if (!input.dispatch) return { partnerId, dispatched: null };

  const [held] = await rowsOf(
    db,
    sql`SELECT dispatch_held_on FROM partner WHERE id = ${partnerId}`,
  );
  if (!held?.dispatch_held_on || !input.owner)
    return { partnerId, dispatched: null };

  return {
    partnerId,
    dispatched: await dispatchPartner(
      db,
      {
        organizationId: input.organizationId,
        partnerId,
        owner: input.owner,
      },
      deps,
    ),
  };
};
