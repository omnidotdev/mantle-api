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
  /** Who the guide is made for, first and last name */
  fullName: string;
  /** The day it is made (YYYY-MM-DD) */
  madeOn: string;
  /** Where their agreement and W-9 stand */
  agreement: "to_sign" | "waiting" | "signed";
  /** Their current code, null until one is live */
  code: string | null;
  /** Other codes of theirs that still earn */
  olderCodes: string[];
  channel: CodeChannel;
  /** The link they share */
  link: string | null;
  /** The Etsy shop with their code applied, when their own link goes elsewhere */
  etsyLink: string | null;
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

export interface GuideSection {
  title: string;
  intro?: string;
  links?: { label: string; url: string }[];
  /** Sits beside the next section that is also half as wide */
  half?: boolean;
  lines?: string[];
}

/** One step of getting started, on the guide and the dashboard alike */
interface GuideStep {
  title: string;
  text: string;
}

export interface Guide {
  title: string;
  /** Who it is for, and its version */
  madeFor: string;
  /** The same, short, for the foot of a guide with several pages */
  stamp: string;
  /** The code to show large, null on a program that shares links alone */
  code: string | null;
  /** What the code does, beside it */
  /** Addresses in the text to show as links */
  inline: { text: string; url: string }[];
  highlights: { value: string; label: string }[];
  steps: GuideStep[];
  intro: string;
  link: string | null;
  linkNote: string;
  sections: GuideSection[];
  /** The posting rules, also among the sections */
  posting: GuideSection[];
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

/** The FTC's own guide for people who post about brands */
const FTC_GUIDE = {
  text: "guide for influencers",
  url: "https://www.ftc.gov/business-guidance/resources/disclosures-101-social-media-influencers",
};

/** What the FTC asks for, as its influencer guide and FAQ put it */
const disclosureRules = (brand: string, isLink: boolean) => [
  "Say it at the start of every post about us. In a video, say it or put it on screen. On a livestream, repeat it.",
  `Any of these work: "Ad", "Sponsored", "I'm a paid ${brand} partner" or "I earn a commission if you use my ${isLink ? "link" : "code"}".`,
  `These are too vague: "collab", "spon", "ambassador" and "affiliate link".`,
  "If the app has a paid partnership label, turn it on too. It isn't enough by itself.",
  "Only talk about things you've actually used, and only say what's true.",
];

/** Rules of ours that every program shares, as the partner agreement has them */
const ownRules = (isLink: boolean) => [
  `Don't use your ${isLink ? "link" : "code"} for yourself or your household, post it on coupon sites, or run search ads on our name.`,
  "Don't leave us reviews, and ask us before you run a giveaway.",
  "Only use music you own or music the app offers for branded posts.",
];

const lines = (value: unknown): string[] =>
  typeof value === "string"
    ? value
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

const longDay = (iso: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${iso}T00:00:00Z`));

const slug = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * Text cut into plain pieces and links, longest address first so one inside
 * another is never taken for it
 */
export const splitLinks = (
  value: string,
  inline: Guide["inline"],
): { text: string; url?: string }[] => {
  if (!inline.length) return [{ text: value }];
  const known = inline
    .map(({ text }) => text)
    .sort((a, b) => b.length - a.length)
    .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(?<![\\w@./-])(${known.join("|")})(?![\\w@/=-])`);

  return value
    .split(pattern)
    .filter(Boolean)
    .map((text) => ({
      text,
      url: inline.find((link) => link.text === text)?.url,
    }));
};

/** A guide's file name: the brand, who it is for and its version */
export const guideFileName = (facts: GuideFacts, version: string) =>
  `${[slug(facts.brand), "partner-guide", slug(facts.fullName), facts.madeOn, version].filter(Boolean).join("-")}.pdf`;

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
      sql`SELECT p.payout_method, pe.first_name, pe.last_name, co.name AS company,
                 p.agreement_signed_on, p.onboarding_partner_signed_on,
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
    fullName:
      [text(row.first_name), text(row.last_name)].filter(Boolean).join(" ") ||
      (text(row.company) ?? ""),
    madeOn: today,
    agreement: row.agreement_signed_on
      ? "signed"
      : row.onboarding_partner_signed_on
        ? "waiting"
        : "to_sign",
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
    etsyLink:
      channel === "etsy" && guidePageLink(site, param, code, "/")
        ? partnerLink(
            {
              etsyShop: text(row.etsy_shop),
              haloStoreId: null,
              haloStoreUrl: null,
              linkSite: null,
            },
            code,
          )
        : null,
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
  version: string | null = null,
): Guide => {
  const { brand, channel, param, email } = facts;
  const code = facts.code;
  const isLink = channel === "link";
  const rate = facts.rate ?? "a commission";
  const sale = isLink ? "invoice" : "order";

  const intro = isLink
    ? `When someone signs up through your link, you earn ${rate} of what they pay for their plans${facts.recurringMonths ? ` for ${facts.recurringMonths} months, starting with their first paid invoice` : ""}.`
    : `${code ? `Your code, ${code},` : "Your code"} takes ${facts.discountPercent}% off for your audience, and you earn ${rate} on the items it covers.`;

  const linkNote = isLink
    ? "People have 30 days after they click to make an account. If they click another partner's link after yours, that one counts."
    : channel === "etsy" && facts.site
      ? "Your link takes people to our site, then to our Etsy shop to check out with your code. They can also type it in on Etsy."
      : "Your link adds the code for that visit. If someone comes back later, they can type it in at checkout.";

  const pageLinks = facts.pages.flatMap(({ label, path }) => {
    const url = guidePageLink(facts.site, param, code, path);
    return url ? [{ label, url }] : [];
  });
  const lower = code?.toLowerCase();

  const sections: GuideSection[] = [];
  if (param && lower)
    sections.push({
      title: "Link to Any Page",
      intro: `Add ?${param}=${lower} to the end of any ${new URL(facts.site ?? "https://example.com").host} address, or &${param}=${lower} if it already has a ? in it.${dashboardUrl ? " You can also paste the page into your dashboard, and it makes the link for you." : ""}`,
      links: [
        ...pageLinks,
        ...(facts.etsyLink
          ? [{ label: "Straight to Etsy", url: facts.etsyLink }]
          : []),
      ],
      lines: facts.notes,
    });
  else if (facts.notes.length)
    sections.push({ title: "Good to Know", lines: facts.notes });

  const posting: GuideSection[] = [
    {
      title: "When You Post",
      intro:
        "The FTC requires you to tell people when you earn from a post or got something free. The basics, from their guide for influencers:",
      lines: disclosureRules(brand, isLink),
    },
    { title: "Our Rules", lines: [...ownRules(isLink), ...facts.posting] },
  ];
  sections.push(
    ...posting,
    {
      title: "How You Earn",
      half: true,
      lines: [
        isLink
          ? "You earn on plan subscriptions, after discounts and credits and before tax. Usage charges and credit packs don't count."
          : `You earn ${rate} of what people pay for the items your code covers, after the discount and before shipping and tax.`,
        isLink
          ? "We can only count people who sign up through your link."
          : "An order only counts if your code is used at checkout. If someone forgets it or uses a different one, it doesn't earn.",
        `We hold each ${sale} for ${facts.holdDays} days. Refunded or cancelled ${sale}s don't earn.`,
        `Anything under ${facts.minimum} carries over to next month.`,
      ],
    },
    {
      title: "Keeping Track",
      half: true,
      lines: [
        ...(dashboardUrl
          ? [
              `Your sales, balance and payments are at ${dashboardUrl.replace("https://", "")}. Sign in with ${PARTNER_SIGN_IN_CLIENT_ID ? "an Omni account that uses the email we have for you" : "the email we have for you"}.`,
            ]
          : []),
        "We email you a statement with every payment.",
        "If something on it looks wrong, tell us within 60 days.",
      ],
    },
    {
      title: "Changing Your Code",
      lines: [
        `${dashboardUrl ? "You can ask for a new code on your dashboard." : `Want a new code? Email ${email ?? "us"}.`} Your old one keeps working, so you don't have to edit old posts.`,
        "If we ever have to replace your code, say because it leaked, we'll send you the new one.",
      ],
    },
  );

  const paidBy = facts.paymentMethod ? ` by ${facts.paymentMethod}` : "";
  const shown = facts.link?.replace("https://", "");
  const steps: GuideStep[] = [
    {
      title: "Try your link",
      text: shown
        ? `Open ${shown} to see what your audience will see.`
        : "We're still setting up your code. You'll get your link with it.",
    },
    {
      title: "Make a post",
      text: `Share your ${isLink ? "link" : "link or code"}, and tell people you earn from it (see the FTC guidelines below).`,
    },
    {
      title: "Get paid",
      text: `We pay once a month${paidBy} when you have at least ${facts.minimum} ready.`,
    },
  ];
  const day = longDay(facts.madeOn);

  return {
    title: `${brand} Partner Guide`,
    madeFor: `Made${facts.fullName ? ` for ${facts.fullName}` : ""} on ${day}${version ? `. Version ${version}` : ""}`,
    stamp: [facts.fullName, day, version && `version ${version}`]
      .filter(Boolean)
      .join(", "),
    inline: [
      ...(dashboardUrl
        ? [
            { text: dashboardUrl.replace("https://", ""), url: dashboardUrl },
            { text: "your dashboard", url: dashboardUrl },
          ]
        : []),
      FTC_GUIDE,
      { text: "Omni account", url: "https://account.omni.dev" },
      ...(facts.etsyLink ? [{ text: "Etsy shop", url: facts.etsyLink }] : []),
      ...(facts.link && shown ? [{ text: shown, url: facts.link }] : []),
      ...(email ? [{ text: email, url: `mailto:${email}` }] : []),
    ],
    code: isLink ? null : code,
    highlights: [
      ...(isLink
        ? []
        : [
            {
              value: `${facts.discountPercent}% off`,
              label: "for your audience",
            },
          ]),
      ...(facts.rate
        ? [{ value: facts.rate, label: "commission for you" }]
        : []),
    ],
    steps,
    intro,
    link: facts.link,
    linkNote,
    sections,
    posting,
    footer: `${email ? `Questions? Email ${email}. ` : ""}${dashboardUrl ? "You can always get the newest copy from your dashboard. " : ""}If anything here is different from your signed agreement, go by the agreement.`,
  };
};
