/**
 * The Partners module's emails, built from plain facts: the owner's monthly
 * digest and the statement a partner gets with each payment. Pure; the caller
 * gathers the facts and sends through the workspace's Herald. Neither ever
 * holds buyer names, emails or addresses
 */

import { sharesReferralLink } from "./links";

import type { ProgramChannels } from "./links";

export interface Email {
  subject: string;
  html: string;
  text: string;
}

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** A legal-entity suffix at the end of a company name, e.g. ", LLC" or " Inc." */
const ENTITY_SUFFIX =
  /[\s,]+(?:L\.?L\.?C|L\.?L\.?P|Inc|Corp|Corporation|Co|Ltd|Limited|PBC|GmbH|S\.?A|B\.?V)\.?$/i;

/**
 * The name a workspace's email goes out under: its company name without the
 * legal-entity suffix, e.g. "MatterForge LLC" sends as "MatterForge". A name
 * that is only a suffix is kept as is
 */
export const brandName = (companyName: string) => {
  const name = companyName.trim();
  return name.replace(ENTITY_SUFFIX, "").trim() || name;
};

/** Money for an email, e.g. $6.20 */
export const formatMoney = (cents: number, currency: string) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency }).format(
    cents / 100,
  );

/** A date for an email, e.g. Dec 1, 2026 */
const formatDay = (isoDate: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));

/** A month for an email, e.g. December 2026 */
const formatMonth = (isoDate: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));

/** A titled list of lines, the unit both emails are made of */
interface Section {
  title: string;
  lines: string[];
  /** A closing note under the list */
  note?: string;
}

const render = (
  subject: string,
  intro: string,
  sections: Section[],
  signOff: string,
): Email => {
  const html = [
    `<p>${escapeHtml(intro)}</p>`,
    ...sections.map(
      (s) =>
        `<h3>${escapeHtml(s.title)}</h3><ul>${s.lines
          .map((line) => `<li>${escapeHtml(line)}</li>`)
          .join("")}</ul>${s.note ? `<p>${escapeHtml(s.note)}</p>` : ""}`,
    ),
    `<p>${escapeHtml(signOff)}</p>`,
  ].join("\n");

  const text = [
    intro,
    ...sections.map((s) =>
      [s.title, ...s.lines.map((line) => `- ${line}`), s.note ?? ""]
        .filter(Boolean)
        .join("\n"),
    ),
    signOff,
  ].join("\n\n");

  return { subject, html, text };
};

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** Everything the owner's monthly digest can mention */
export interface DigestFacts {
  /** The day it goes out (YYYY-MM-DD) */
  day: string;
  currency: string;
  /**
   * Partners whose balance reached the minimum payment, and ended partners
   * whose last hold cleared (`final`), paid whatever their balance
   */
  due: {
    name: string;
    owedCents: number;
    agreementSigned: boolean;
    taxFormReceived: boolean;
    final: boolean;
  }[];
  /** Partners (not removed) who have not signed their agreement */
  unsigned: string[];
  reviewCount: number;
  unimportedCouponOrders: number;
  lastImportedOrderOn: string | null;
  couponsToTurnOff: {
    code: string;
    partnerName: string;
    reason: string;
    /** Where the code is turned off; Etsy when absent */
    channel?: "etsy" | "halo";
  }[];
  codesUsedAfterEnd: {
    code: string;
    orders: number;
    latestOn: string;
    /** Where the code is turned off; Etsy when absent */
    channel?: "etsy" | "halo";
  }[];
  /**
   * Payments whose statement was not sent to the partner (it failed, or they
   * had no email then)
   */
  unsentStatements: { name: string; paidOn: string; amountCents: number }[];
  /**
   * The Etsy Orders export to import so refunds and cancellations reach
   * Mantle before commissions are approved: from this day (the longest hold
   * plus a margin) to today. Null when no commission is pending
   */
  reimportFrom: string | null;
  /**
   * In January: the people (or companies) paid at least the 1099-NEC
   * threshold for the past calendar year across the workspace's programs
   * (see ./taxForms). What they were paid counts the retail value of free
   * products and plan access given that year (`nonCashCents`) with the cash
   */
  taxForms: {
    year: number;
    thresholdCents: number;
    partners: { name: string; paidCents: number; nonCashCents: number }[];
  } | null;
}

const TURN_OFF_REASONS: Record<string, string> = {
  code_off: "code switched off",
  partner_paused: "partner paused",
  partner_removed: "partner removed",
  partner_ended: "partner's end date passed",
};

/**
 * The owner's monthly to-do list for the partner program, or null when there
 * is nothing to do. Lists partners ready to be paid (and what still blocks
 * them), final payments due, statements not sent, agreements not signed,
 * orders to review, Etsy orders to import (and the export that catches
 * refunds before approval), coupons to turn off, codes still used after they
 * stopped earning, and in January the partners who need a 1099-NEC
 */
export const ownerDigest = (
  facts: DigestFacts,
  workspaceName: string,
): Email | null => {
  const money = (cents: number) => formatMoney(cents, facts.currency);
  const sections: Section[] = [];

  if (facts.due.length)
    sections.push({
      title: "Ready to pay",
      lines: facts.due.map((p) => {
        const blockers = [
          p.agreementSigned ? null : "signed agreement",
          p.taxFormReceived ? null : "tax form",
        ].filter(Boolean);
        return `${p.name}: ${money(p.owedCents)}${p.final ? ", final payment due" : ""}${blockers.length ? ` (waiting on: ${blockers.join(", ")})` : ""}`;
      }),
      note: facts.due.some((p) => p.final)
        ? "Before paying, check that their recent posts with the code say they earn from it. Then pay them and record the payment in Mantle. A final payment is an ended partner's remaining balance, paid even below the minimum."
        : "Before paying, check that their recent posts with the code say they earn from it. Then pay them and record the payment in Mantle.",
    });

  if (facts.unsentStatements.length)
    sections.push({
      title: "Payment statements not sent",
      lines: facts.unsentStatements.map(
        (p) => `${p.name}: ${money(p.amountCents)} paid ${formatDay(p.paidOn)}`,
      ),
      note: "Each payment comes with a statement of the orders it covers. Open the partner in Mantle and send it again.",
    });

  if (facts.unsigned.length)
    sections.push({
      title: "Agreements not signed yet",
      lines: facts.unsigned,
      note: "Nothing is sent to these partners and they cannot be paid until you record when they signed.",
    });

  if (facts.reviewCount)
    sections.push({
      title: "Orders to review",
      lines: [
        `${plural(facts.reviewCount, "order is", "orders are")} held for review and earn nothing until you count or exclude them.`,
      ],
    });

  if (facts.unimportedCouponOrders)
    sections.push({
      title: "Etsy orders to import",
      lines: [
        `${plural(facts.unimportedCouponOrders, "order", "orders")} with a coupon came in ${
          facts.lastImportedOrderOn
            ? `after ${formatDay(facts.lastImportedOrderOn)}, the last day you imported`
            : "and no orders have been imported yet"
        }.`,
      ],
      note: "Download Etsy's Orders export and import it in Mantle so partners are credited.",
    });

  if (facts.reimportFrom)
    sections.push({
      title: "Catch refunds before approval",
      lines: [
        `Import Etsy's Orders export covering ${formatDay(facts.reimportFrom)} through today, even if you imported some of those orders already.`,
      ],
      note: "Commissions are approved once their hold ends. A fresh export lets Mantle see refunds and cancellations first, so those orders earn nothing.",
    });

  // One section per channel, since each is turned off in its own admin
  for (const [channel, label, noun] of [
    ["etsy", "Etsy", "coupons"],
    ["halo", "Halo", "discount codes"],
  ] as const) {
    const coupons = facts.couponsToTurnOff.filter(
      (c) => (c.channel ?? "etsy") === channel,
    );
    if (coupons.length)
      sections.push({
        title: `${label} ${noun} to turn off`,
        lines: coupons.map(
          (c) =>
            `${c.code} (${c.partnerName}, ${TURN_OFF_REASONS[c.reason] ?? c.reason})`,
        ),
        note: `Turn these off in ${label}, then mark each one off in Mantle.`,
      });
  }

  if (facts.codesUsedAfterEnd.length)
    sections.push({
      title: "Codes used after they stopped earning",
      lines: facts.codesUsedAfterEnd.map(
        (c) =>
          `${c.code}: ${plural(c.orders, "order", "orders")}, latest ${formatDay(c.latestOn)}`,
      ),
      note: facts.codesUsedAfterEnd.every((c) => c.channel === "halo")
        ? "These orders earn nothing. Turn the discount code off in Halo if it is still on."
        : facts.codesUsedAfterEnd.some((c) => c.channel === "halo")
          ? "These orders earn nothing. Turn each code off in Etsy or Halo, wherever it is still on."
          : "These orders earn nothing. Turn the coupon off in Etsy if it is still on.",
    });

  if (facts.taxForms?.partners.length)
    sections.push({
      title: `1099-NEC forms for ${facts.taxForms.year}`,
      lines: facts.taxForms.partners.map((p) =>
        p.nonCashCents > 0
          ? `${p.name}: ${money(p.paidCents)} paid, ${money(p.nonCashCents)} of it in free products or plan access`
          : `${p.name}: ${money(p.paidCents)} paid`,
      ),
      note: `These partners were paid ${money(facts.taxForms.thresholdCents).replace(/\.00$/, "")} or more in ${facts.taxForms.year}, counting the retail value of free products and plan access they were given. File a 1099-NEC for each by January 31.`,
    });

  if (!sections.length) return null;

  const month = formatMonth(facts.day);

  return render(
    `Partner program to-do for ${month}`,
    `Here is what your partner program needs this month.`,
    sections,
    `This summary is sent on the first of each month for ${workspaceName}.`,
  );
};

/** Someone waiting for review, as the owner is told of them */
export interface WaitingApplication {
  name: string;
  /** They were invited and sent their details, not applied from a site */
  invited: boolean;
}

/** Most names listed in one email */
const WAITING_SHOWN = 20;

/** Tells the owner who waits for review. Names are as people typed them */
export const applicationsToReview = (
  waiting: WaitingApplication[],
  program: string,
): Email => {
  const more = waiting.length - WAITING_SHOWN;

  return render(
    `${plural(waiting.length, "partner application", "partner applications")} to review`,
    `${waiting.length === 1 ? "Someone is" : `${waiting.length} people are`} waiting to join ${program}.`,
    [
      {
        title: "To review",
        lines: [
          ...waiting
            .slice(0, WAITING_SHOWN)
            .map(
              ({ name, invited }) =>
                `${name.slice(0, 80)}, ${invited ? "accepted your invite" : "applied from your site"}`,
            ),
          ...(more > 0 ? [`and ${more} more`] : []),
        ],
      },
    ],
    "To approve or decline, open Partners in Mantle, then Applications. They haven't been sent anything.",
  );
};

/** One payment's facts, for the partner's statement */
export interface StatementFacts {
  partnerName: string;
  workspaceName: string;
  currency: string;
  paidOn: string;
  amountCents: number;
  method: string | null;
  reference: string | null;
  /** Commissions this payment covers, oldest first */
  orders: {
    occurredOn: string;
    orderNumber: string;
    /** Where the sale happened; an Omni sale is a subscription invoice */
    channel?: SaleChannel;
    saleCents: number;
    rate: number;
    commissionCents: number;
  }[];
  /**
   * Commissions paid earlier and reversed since (refunds, chargebacks), taken
   * off this payment
   */
  clawbacks: {
    occurredOn: string;
    orderNumber: string;
    channel?: SaleChannel;
    commissionCents: number;
    /**
     * Why it was taken back: a refund, a chargeback, or anything else (held
     * for review, or reversed by hand); a refund when omitted
     */
    reason?: "refund" | "chargeback" | "other";
  }[];
}

export type SaleChannel = "etsy" | "omni" | "halo";

/** What a partner calls a sale: a subscription invoice on Omni, an order elsewhere */
const saleNoun = (channel: SaleChannel | undefined) =>
  channel === "omni" ? "invoice" : "order";

/** The plural noun for a list of sales: invoices only when every one is */
const salesNoun = (sales: { channel?: SaleChannel }[]) =>
  sales.every((s) => s.channel === "omni") ? "invoices" : "orders";

const capitalized = (word: string) =>
  `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/**
 * The statement a partner gets with a payment: the orders (or, for a
 * subscription program, the invoices) it covers and what was taken off
 */
export const payoutStatement = (facts: StatementFacts): Email => {
  const money = (cents: number) => formatMoney(cents, facts.currency);
  const sections: Section[] = [];

  if (facts.orders.length)
    sections.push({
      title: `${capitalized(salesNoun(facts.orders))} covered`,
      lines: facts.orders.map(
        (o) =>
          `${formatDay(o.occurredOn)}, ${saleNoun(o.channel)} ${o.orderNumber}: ${money(o.saleCents)} ${o.channel === "omni" ? "paid" : "sale"}, ${(o.rate * 100).toFixed(2).replace(/\.?0+$/, "")}% = ${money(o.commissionCents)}`,
      ),
    });

  const takenOff = (c: StatementFacts["clawbacks"][number]) =>
    `${formatDay(c.occurredOn)}, ${saleNoun(c.channel)} ${c.orderNumber}: -${money(c.commissionCents)}`;
  const takenBack = (reason: "refund" | "chargeback" | "other") =>
    facts.clawbacks.filter((c) => (c.reason ?? "refund") === reason);
  const refunds = takenBack("refund");
  const chargebacks = takenBack("chargeback");
  const others = takenBack("other");

  if (refunds.length)
    sections.push({
      title: "Refunded after an earlier payment",
      lines: refunds.map(takenOff),
      note: `These ${salesNoun(refunds)} were refunded after their commission was paid, so it is taken off this payment.`,
    });

  if (chargebacks.length)
    sections.push({
      title: "Charged back after an earlier payment",
      lines: chargebacks.map(takenOff),
      note: `These ${salesNoun(chargebacks)} were charged back after their commission was paid, so it is taken off this payment. If a chargeback is won, its commission is paid again on a later payment.`,
    });

  if (others.length)
    sections.push({
      title: "Taken back after an earlier payment",
      lines: others.map(takenOff),
      note: `The commission on these ${salesNoun(others)} was taken back after it was paid, for example while one is reviewed, so it is taken off this payment. If one counts again, its commission is paid again on a later payment.`,
    });

  const how = [
    facts.method,
    facts.reference ? `reference ${facts.reference}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  return render(
    `Your partner payment from ${facts.workspaceName}`,
    `Hi ${facts.partnerName || "there"}, ${facts.workspaceName} sent you ${money(facts.amountCents)} on ${formatDay(facts.paidOn)}${how ? ` (${how})` : ""}.`,
    sections,
    `Thank you for sharing ${facts.workspaceName}. Reply to this email with any questions.`,
  );
};

/** The blanks a welcome email may hold, filled from the partner and program */
export const WELCOME_BLANKS = [
  "[NAME]",
  "[FULL NAME]",
  "[CODE]",
  "[LINK]",
  "[DISCOUNT]",
  "[RATE]",
  "[MONTHS]",
  "[MINIMUM]",
  "[HOLD DAYS]",
  "[BRAND]",
  "[SENDER]",
] as const;

type WelcomeBlank = (typeof WELCOME_BLANKS)[number];

export const DEFAULT_WELCOME_SUBJECT = "Welcome to the [BRAND] partner program";

/**
 * Mantle's welcome when a program has none of its own: the partner's code,
 * their link, how they earn and get paid, and that the agreement is on its
 * way through a secure signing link
 */
export const DEFAULT_WELCOME_MESSAGE = `Hi [NAME],

Welcome to [BRAND] partners, really glad to have you.

Your code is [CODE]. It gets your audience [DISCOUNT] off anything in the shop, and you earn [RATE] on every order that uses it. This link applies it for them: [LINK]

Payouts go out monthly once your balance hits [MINIMUM], after a [HOLD DAYS]-day window for returns, and each one comes with a statement of the orders it covers. Whenever you post about [BRAND], make it clear up front that you're a partner (#ad works). The FTC requires it.

You'll get the partner agreement and a W-9 in a separate email from Signet, Omni's e-signing service. Either of us can end this anytime.

Thanks,
[SENDER]
[BRAND]`;

const URL_PATTERN = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/g;

/** Plain text as email HTML: paragraphs, line breaks and links */
const textToHtml = (text: string) =>
  text
    .split(/\n{2,}/)
    .map(
      (paragraph) =>
        `<p>${escapeHtml(paragraph)
          .replace(URL_PATTERN, (url) => `<a href="${url}">${url}</a>`)
          .replaceAll("\n", "<br>")}</p>`,
    )
    .join("\n");

/** The blanks in a welcome's subject or message that have no value */
export const missingWelcomeBlanks = (
  template: { subject: string; message: string },
  values: Partial<Record<WelcomeBlank, string | null>>,
): WelcomeBlank[] =>
  WELCOME_BLANKS.filter(
    (blank) =>
      (template.subject.includes(blank) || template.message.includes(blank)) &&
      !values[blank]?.trim(),
  );

/**
 * A partner's welcome email: the program's subject and message (Mantle's own
 * when it has none) with every blank filled. The caller checks no blank is
 * missing first
 */
export const welcomeEmail = (
  template: { subject?: string | null; message?: string | null },
  values: Partial<Record<WelcomeBlank, string | null>>,
): Email => {
  const fill = (text: string) =>
    WELCOME_BLANKS.reduce(
      (filled, blank) => filled.replaceAll(blank, values[blank]?.trim() ?? ""),
      text,
    );
  const subject = fill(
    template.subject?.trim() || DEFAULT_WELCOME_SUBJECT,
  ).replace(/\s+/g, " ");
  const text = `${fill(template.message?.trim() || DEFAULT_WELCOME_MESSAGE).trim()}\n`;

  return { subject, html: textToHtml(text.trim()), text };
};

const INVITE_SUBJECT = "Partnering with [BRAND]";

/**
 * The invite for a program that pays on shop orders through a code. A code
 * may leave products out (Halo codes are scoped to the products they cover),
 * so it never promises "anything in the shop"
 */
const SHOP_INVITE_MESSAGE = `Hi [NAME],

I'd like to invite you to join [BRAND] as a partner.

You'd get your own code that gives your audience [DISCOUNT] off the products it covers, and you earn [RATE] of what they pay for those products, before shipping and tax. We'll tell you which products your code covers, and we may also send you free products to try and show.

Payouts go out monthly once your balance reaches [MINIMUM], after a [HOLD DAYS]-day window for returns, and each one comes with a statement listing its orders.

Anything you post about [BRAND] has to say up front that you're a partner (#ad works), including posts about free products and posts that don't share your code. The FTC requires it. Either of us can end this anytime.

If you're in, I'll send the partner agreement and a W-9 through Signet, Omni's e-signing service. It only takes a few minutes.

Would you like to join?

Best,
[SENDER]
[BRAND]`;

/**
 * What a link program's customer earns its partner: their plan invoices for
 * the program's recurring months, or their first payment alone without months
 */
const LINK_INVITE_EARNING = {
  recurring:
    "you earn [RATE] of what they pay for [BRAND] plans for [MONTHS] months from their first payment",
  firstPayment: "you earn [RATE] of their first payment for [BRAND] plans",
} as const;

/**
 * The invite for a program that credits sign-ups through a referral link
 * and pays on plan invoices (Omni), for a set number of months or the first
 * invoice alone. There is no buyer discount, so [DISCOUNT] never appears
 */
const linkInviteMessage = (earning: string) => `Hi [NAME],

I'd like to invite you to join [BRAND] as a partner.

You'd get your own link to share. When someone clicks it and makes a new [BRAND] account within 30 days, ${earning}. Usage charges, like bandwidth and credit purchases, earn nothing.

Payouts go out monthly once your balance reaches [MINIMUM], after a [HOLD DAYS]-day window for refunds, and each one comes with a statement listing its invoices.

Anything you post about [BRAND] has to say up front that you're a partner (#ad works), including posts about free access and posts that don't share your link. The FTC requires it. Either of us can end this anytime.

If you're in, I'll send the partner agreement and a W-9 through Signet, Omni's e-signing service. It only takes a few minutes.

Would you like to join?

Best,
[SENDER]
[BRAND]`;

/** A program as its invite reads it: where its codes live, and its recurring months */
export interface InviteProgram extends ProgramChannels {
  /** Months a referred customer's invoices earn; null when only the first one does */
  recurringMonths?: number | null;
}

/**
 * The invite's subject and message for a program: the link invite when its
 * partners share a referral link (a link site and neither an Etsy shop nor a
 * Halo store), worded for its recurring months or for the first payment
 * alone when it has none, the shop invite otherwise
 */
export const inviteTemplate = (
  program: InviteProgram,
): { subject: string; message: string } => ({
  subject: INVITE_SUBJECT,
  message: sharesReferralLink(program)
    ? linkInviteMessage(
        program.recurringMonths == null
          ? LINK_INVITE_EARNING.firstPayment
          : LINK_INVITE_EARNING.recurring,
      )
    : SHOP_INVITE_MESSAGE,
});

/**
 * The invite with the program's facts filled in, for a Herald template. The
 * caller checks no blank is missing first (`missingWelcomeBlanks` on
 * `inviteTemplate`)
 */
export const inviteEmail = (
  program: InviteProgram,
  values: Partial<Record<WelcomeBlank, string | null>>,
): Email => welcomeEmail(inviteTemplate(program), values);
