/**
 * A partner's guide: their link, how to link to a page, how they earn and get
 * paid, and the posting rules, always from the program's live settings and
 * their own code and rate. The dashboard shows it and serves it as a PDF
 * (./guidePdf), so a copy is current whenever it is opened
 */

import { sql } from "drizzle-orm";

import { PARTNER_SIGN_IN_CLIENT_ID } from "lib/config/env.config";
import { workspaceDay } from "lib/time/workspaceTimeZone";
import { formatWholeMoney, partnerRulesSql, rateText } from "./agreement";
import { programChannel } from "./channelCodes";
import { brandName } from "./emails";
import { partnerLink } from "./links";
import { toCents } from "./store";

import type { dbPool } from "lib/db/db";
import type { Rule } from "./agreement";
import type { CodeChannel } from "./channelCodes";

type Db = typeof dbPool;

/** What a guide is written from */
export interface GuideFacts {
  brand: string;
  partnerName: string;
  /** Their current code, null until one is live */
  code: string | null;
  /** Other codes of theirs that still earn */
  olderCodes: string[];
  channel: CodeChannel;
  /** The link they share */
  link: string | null;
  /** The site page links are made on, and the parameter that carries the code */
  site: string | null;
  param: string | null;
  rate: string | null;
  discountPercent: number;
  recurringMonths: number | null;
  holdDays: number;
  minimum: string;
  paymentMethod: string | null;
  email: string | null;
  accent: string;
  logo: string | null;
  pages: { label: string; path: string }[];
  notes: string[];
  posting: string[];
}

interface GuideSection {
  title: string;
  intro?: string;
  links?: { label: string; url: string }[];
  lines?: string[];
}

export interface Guide {
  title: string;
  intro: string;
  link: string | null;
  linkNote: string;
  sections: GuideSection[];
  footer: string;
}

const DEFAULT_ACCENT = "#1f2937";

/** Which parameter a brand site's pages read a partner's code from */
const SITE_PARAM: Record<CodeChannel, string | null> = {
  // The brand's own site, which passes the code on to its Etsy shop
  etsy: "partner",
  halo: "code",
  link: "ref",
  none: null,
};

const DEFAULT_POSTING = [
  "Say you're a partner in every post about us, up front where people see it. #ad works. In videos, say it or show it on screen.",
  "Only talk about what you've used, and keep it true.",
  "Don't use your own code or link, or have your household use it, and don't post it on coupon sites.",
  "Don't leave reviews of us, and ask us before running a giveaway.",
];

const lines = (value: unknown): string[] =>
  typeof value === "string"
    ? value
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * A link to a page of the brand's site carrying a code, or null for an
 * address on another site. Anything already set for the code is replaced
 */
export const guidePageLink = (
  site: string | null,
  param: string | null,
  code: string | null,
  page: string,
): string | null => {
  if (!site || !param || !code) return null;

  try {
    const base = new URL(site.toLowerCase());
    const typed = page.trim();
    const full = /^https?:\/\//i.test(typed)
      ? typed
      : typed.toLowerCase().startsWith(base.host)
        ? `https://${typed}`
        : `/${typed.replace(/^\/+/, "")}`;
    const url = new URL(full, base);
    if (url.host !== base.host) return null;
    url.protocol = "https:";
    url.searchParams.set(param, code.toLowerCase());

    return url.toString();
  } catch {
    return null;
  }
};

/** Load what a partner's guide is written from, or null when they are gone */
export const loadGuideFacts = async (
  db: Db,
  partnerId: string,
): Promise<GuideFacts | null> => {
  const [owner] = (
    await db.execute(
      sql`SELECT organization_id FROM partner WHERE id = ${partnerId}`,
    )
  ).rows as { organization_id: string }[];
  if (!owner) return null;

  const today = await workspaceDay(db, owner.organization_id);
  const [row] = (
    await db.execute(
      sql`SELECT p.payout_method, pe.first_name, co.name AS company,
                 prog.name AS program_name, prog.etsy_shop, prog.link_site,
                 prog.halo_store_id::text AS halo_store_id, prog.halo_store_url,
                 prog.recurring_months, prog.buyer_discount_percent,
                 prog.hold_days, prog.minimum_payout, prog.currency,
                 prog.partner_sender_email, prog.guide_site, prog.guide_accent,
                 prog.guide_logo, prog.guide_pages, prog.guide_notes,
                 prog.guide_posting, s.company_name, s.email,
                 ARRAY(SELECT rc.code FROM referral_code rc
                        WHERE rc.partner_id = p.id AND rc.active
                          AND NOT rc.etsy_coupon_pending
                        ORDER BY rc.created_at DESC, rc.code) AS codes,
                 ${partnerRulesSql(today)}
            FROM partner p
            JOIN partner_program prog ON prog.id = p.program_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
            LEFT JOIN organization_settings s ON s.organization_id = p.organization_id
           WHERE p.id = ${partnerId}`,
    )
  ).rows as Record<string, unknown>[];
  if (!row) return null;

  const [code = null, ...olderCodes] = (row.codes as string[]) ?? [];
  const channel = programChannel(row);
  const site =
    channel === "etsy"
      ? text(row.guide_site)
      : channel === "halo"
        ? text(row.halo_store_url)
        : text(row.link_site);
  const param = site ? SITE_PARAM[channel] : null;
  const company = text(row.company_name);

  return {
    brand: company ? brandName(company) : String(row.program_name),
    partnerName: text(row.first_name) ?? text(row.company) ?? "",
    code,
    olderCodes,
    channel,
    link:
      guidePageLink(site, param, code, "/") ??
      partnerLink(
        {
          etsyShop: text(row.etsy_shop),
          haloStoreId: text(row.halo_store_id),
          haloStoreUrl: text(row.halo_store_url),
          linkSite: text(row.link_site),
        },
        code,
      ),
    site,
    param,
    rate: rateText((row.partner_rule ?? row.program_rule) as Rule),
    discountPercent: Number(row.buyer_discount_percent ?? 0),
    recurringMonths:
      row.recurring_months == null ? null : Number(row.recurring_months),
    holdDays: Number(row.hold_days ?? 0),
    minimum: formatWholeMoney(
      toCents(String(row.minimum_payout ?? "0")),
      String(row.currency ?? "USD"),
    ),
    paymentMethod: text(row.payout_method),
    email: text(row.partner_sender_email) ?? text(row.email),
    accent: text(row.guide_accent) ?? DEFAULT_ACCENT,
    logo: text(row.guide_logo),
    pages: lines(row.guide_pages).flatMap((line) => {
      const [label, path] = line.split("|").map((part) => part.trim());
      return label && path ? [{ label, path }] : [];
    }),
    notes: lines(row.guide_notes),
    posting: lines(row.guide_posting),
  };
};

/** The guide's text, shared by the dashboard and the PDF */
export const buildGuide = (
  facts: GuideFacts,
  dashboardUrl: string | null,
): Guide => {
  const { brand, channel, param, email } = facts;
  const code = facts.code;
  const isLink = channel === "link";
  const rate = facts.rate ?? "a commission";
  const sale = isLink ? "invoice" : "order";

  const intro = isLink
    ? `When someone signs up through your link, you earn ${rate} of what they pay for their plans${facts.recurringMonths ? ` for ${facts.recurringMonths} months, starting with their first paid invoice` : ""}.`
    : `${code ? `Your code, ${code},` : "Your code"} takes ${facts.discountPercent}% off for your audience, and you earn ${rate} of the item total on what it covers in every order that uses it.`;

  const linkNote = isLink
    ? "People have 30 days after the click to create an account. If they click another partner's link later, that one counts."
    : channel === "etsy" && facts.site
      ? "It carries your code to our Etsy shop, where checkout happens. People can also type the code in the Etsy cart."
      : "It applies your code for that visit. Someone who comes back later can type the code in.";

  const pageLinks = facts.pages.flatMap(({ label, path }) => {
    const url = guidePageLink(facts.site, param, code, path);
    return url ? [{ label, url }] : [];
  });
  const lower = code?.toLowerCase();

  const sections: GuideSection[] = [];
  if (param && lower)
    sections.push({
      title: "Link to a Specific Page",
      intro: `Open the page you want, copy its address, and add ?${param}=${lower} to the end. If the address already has a ?, add &${param}=${lower} instead.`,
      links: pageLinks,
      lines: [
        ...facts.notes,
        "Open your link once before you post it, to check it.",
      ],
    });
  else if (facts.notes.length)
    sections.push({ title: "Good to Know", lines: facts.notes });

  sections.push(
    {
      title: "How You Earn",
      lines: [
        isLink
          ? "Plan subscriptions count, after discounts and credits, without tax. Usage charges and credit packs earn nothing."
          : "The item total is after the discount, without shipping or tax.",
        `Each ${sale} is held for ${facts.holdDays} days. Refunded and cancelled ones earn nothing.`,
        `We pay monthly${facts.paymentMethod ? ` by ${facts.paymentMethod}` : ""} once your balance reaches ${facts.minimum}. Smaller balances carry over.`,
      ],
    },
    {
      title: "Your Numbers",
      lines: [
        ...(dashboardUrl
          ? [
              `See your sales, balance and payments any time at ${dashboardUrl.replace("https://", "")}. ${PARTNER_SIGN_IN_CLIENT_ID ? "Sign in with an Omni account that uses the email we have for you." : "Sign in with the email we have for you."}`,
            ]
          : []),
        "Each payment comes with an emailed statement of what it covers.",
        "If something on a statement looks wrong, tell us within 60 days.",
      ],
    },
    {
      title: "Changing Your Code",
      lines: [
        `Want a different code? ${dashboardUrl ? "Ask for it on your dashboard" : `Email ${email ?? "us"}`}.`,
        `Your old code keeps working and earning, so ${isLink ? "links" : "links and codes"} you already posted still count. Use the new one from then on, and update your bio and pinned posts when you can.`,
        "If we ever have to turn an old code off, for example because it leaked, we'll tell you first so you can update your links.",
      ],
    },
    {
      title: "When You Post",
      lines: facts.posting.length ? facts.posting : DEFAULT_POSTING,
    },
  );

  return {
    title: `${brand} Partner Guide`,
    intro,
    link: facts.link,
    linkNote,
    sections,
    footer: `${email ? `Questions: ${email}. ` : ""}This is a summary. Your signed partner agreement has the full terms and applies if anything here differs.`,
  };
};
