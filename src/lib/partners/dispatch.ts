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
import describeError from "lib/logging/describeError";
import { legalName } from "lib/people/legalName";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import { formatWholeMoney, partnerRulesSql, rateText } from "./agreement";
import { askedCode, ensurePartnerCode, programChannel } from "./channelCodes";
import {
  DEFAULT_WELCOME_MESSAGE,
  DEFAULT_WELCOME_SUBJECT,
  brandName,
  missingWelcomeBlanks,
  welcomeEmail,
} from "./emails";
import { partnerLink } from "./links";
import { fromOf, workspaceSender } from "./notify";
import { sendPartnerOnboarding } from "./onboarding";
import { PartnerLedgerError, toCents } from "./store";

import type { dbPool } from "lib/db/db";
import type { SignetOwner } from "lib/signet/client";
import type { Rule } from "./agreement";
import type { Send, Sender } from "./notify";

/** The database, with its pool for plain queries */
type Db = typeof dbPool;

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

/** The partner and program facts a dispatch reads, with the rules in force on `day` */
const loadPartner = async (
  db: Db,
  organizationId: string,
  partnerId: string,
  day: string,
) =>
  (
    await rowsOf(
      db,
      sql`SELECT p.id, p.status, p.agreement_signed_on, p.welcome_sent_on,
                 p.onboarding_document_id, p.tax_form_url,
                 pe.first_name, pe.middle_name, pe.last_name, co.name AS company,
                 nullif(trim(coalesce(pe.emails[1], co.email, '')), '') AS email,
                 prog.id AS program_id, prog.name AS program_name, prog.etsy_shop,
                 prog.link_site, prog.recurring_months,
                 prog.buyer_discount_percent, prog.minimum_payout, prog.hold_days,
                 prog.currency, prog.partner_sender_email,
                 prog.welcome_subject, prog.welcome_message,
                 prog.halo_store_id::text AS halo_store_id, prog.halo_store_url,
                 s.company_name,
                 ${partnerRulesSql(day)}
            FROM partner p
            JOIN partner_program prog ON prog.id = p.program_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
            LEFT JOIN organization_settings s ON s.organization_id = p.organization_id
           WHERE p.id = ${partnerId} AND p.organization_id = ${organizationId}`,
    )
  )[0];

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

  // The workspace's day, in its time zone
  const today = await workspaceDay(db, organizationId);
  const partner = await loadPartner(db, organizationId, partnerId, today);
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
      program: {
        etsyShop:
          typeof partner.etsy_shop === "string" ? partner.etsy_shop : null,
        haloStoreId:
          typeof partner.halo_store_id === "string"
            ? partner.halo_store_id
            : null,
        linkSite:
          typeof partner.link_site === "string" ? partner.link_site : null,
      },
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
    "[LINK]": partnerLink(
      {
        etsyShop,
        haloStoreId:
          typeof partner.halo_store_id === "string"
            ? partner.halo_store_id
            : null,
        haloStoreUrl:
          typeof partner.halo_store_url === "string"
            ? partner.halo_store_url
            : null,
        linkSite:
          typeof partner.link_site === "string" ? partner.link_site : null,
      },
      code.code,
    ),
    "[DISCOUNT]":
      partner.buyer_discount_percent == null
        ? null
        : `${Number(partner.buyer_discount_percent)}%`,
    "[RATE]": rateText(
      (partner.partner_rule as Rule) ?? (partner.program_rule as Rule),
    ),
    "[MONTHS]":
      partner.recurring_months == null
        ? null
        : String(Number(partner.recurring_months)),
    "[MINIMUM]": formatWholeMoney(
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
      sql`UPDATE partner SET dispatch_held_on = coalesce(dispatch_held_on, ${today}::date),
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
      sql`UPDATE partner SET welcome_sent_on = ${today}::date, updated_at = now()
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
          `[partners] ${organizationId}: welcome email to partner ${partnerId} failed (${describeError(err)})`,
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
