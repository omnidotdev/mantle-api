/**
 * The Partners module's emails, built from plain facts: the owner's monthly
 * digest and the statement a partner gets with each payment. Pure; the caller
 * gathers the facts and sends through the workspace's Herald. Neither ever
 * holds buyer names, emails or addresses
 */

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
  /** Partners whose balance reached the minimum payment */
  due: {
    name: string;
    owedCents: number;
    agreementSigned: boolean;
    taxFormReceived: boolean;
  }[];
  /** Partners (not removed) who have not signed their agreement */
  unsigned: string[];
  reviewCount: number;
  unimportedCouponOrders: number;
  lastImportedOrderOn: string | null;
  couponsToTurnOff: { code: string; partnerName: string; reason: string }[];
  codesUsedAfterEnd: { code: string; orders: number; latestOn: string }[];
  /** In January: partners paid $600 or more in the past calendar year */
  taxForms: {
    year: number;
    partners: { name: string; paidCents: number }[];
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
 * them), agreements not signed, orders to review, Etsy orders to import,
 * coupons to turn off, codes still used after they stopped earning, and in
 * January the partners who need a 1099-NEC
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
        return `${p.name}: ${money(p.owedCents)}${blockers.length ? ` (waiting on: ${blockers.join(", ")})` : ""}`;
      }),
      note: "Before paying, check that their recent posts with the code say they earn from it. Then pay them and record the payment in Mantle.",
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

  if (facts.couponsToTurnOff.length)
    sections.push({
      title: "Etsy coupons to turn off",
      lines: facts.couponsToTurnOff.map(
        (c) =>
          `${c.code} (${c.partnerName}, ${TURN_OFF_REASONS[c.reason] ?? c.reason})`,
      ),
      note: "Turn these off in Etsy, then mark each one off in Mantle.",
    });

  if (facts.codesUsedAfterEnd.length)
    sections.push({
      title: "Codes used after they stopped earning",
      lines: facts.codesUsedAfterEnd.map(
        (c) =>
          `${c.code}: ${plural(c.orders, "order", "orders")}, latest ${formatDay(c.latestOn)}`,
      ),
      note: "These orders earn nothing. Turn the coupon off in Etsy if it is still on.",
    });

  if (facts.taxForms?.partners.length)
    sections.push({
      title: `1099-NEC forms for ${facts.taxForms.year}`,
      lines: facts.taxForms.partners.map(
        (p) => `${p.name}: ${money(p.paidCents)} paid`,
      ),
      note: `These partners were paid $600 or more in ${facts.taxForms.year}. File a 1099-NEC for each by January 31.`,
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
    saleCents: number;
    rate: number;
    commissionCents: number;
  }[];
  /** Commissions paid earlier and reversed since (refunds), taken off this payment */
  clawbacks: {
    occurredOn: string;
    orderNumber: string;
    commissionCents: number;
  }[];
}

/** The statement a partner gets with a payment: the orders it covers and what was taken off */
export const payoutStatement = (facts: StatementFacts): Email => {
  const money = (cents: number) => formatMoney(cents, facts.currency);
  const sections: Section[] = [];

  if (facts.orders.length)
    sections.push({
      title: "Orders covered",
      lines: facts.orders.map(
        (o) =>
          `${formatDay(o.occurredOn)}, order ${o.orderNumber}: ${money(o.saleCents)} sale, ${(o.rate * 100).toFixed(2).replace(/\.?0+$/, "")}% = ${money(o.commissionCents)}`,
      ),
    });

  if (facts.clawbacks.length)
    sections.push({
      title: "Refunded after an earlier payment",
      lines: facts.clawbacks.map(
        (c) =>
          `${formatDay(c.occurredOn)}, order ${c.orderNumber}: -${money(c.commissionCents)}`,
      ),
      note: "These orders were refunded after their commission was paid, so it is taken off this payment.",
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
