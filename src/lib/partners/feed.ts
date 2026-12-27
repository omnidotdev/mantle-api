/**
 * A partner's product feed: the brand's products a partner's own site
 * features, resolved live from the workspace's catalog, so a delisted or
 * repriced product changes on the site's next read. The brand picks the
 * products by rule (partner_product_pick); the site reads the feed with a
 * site key tied to the partner (`partners:feed`) and sees public fields only:
 * name, photo, price, category, the collections it was picked by, and the
 * Etsy listing link carrying the partner's code. Never cost, supplier, stock,
 * print files or record ids.
 *
 * The feed is live while the partner is approved and within their dates, the
 * program is active, Partners is on, and the partner has a live Etsy code.
 * Otherwise a site key reads it empty, so the site hides its block
 */

import { localDay } from "lib/time/localDay";

/** Runs one statement and returns its rows */
export type FeedQuery = (
  text: string,
  values: unknown[],
) => Promise<readonly Record<string, unknown>[]>;

/** Most products one feed returns */
const PARTNER_FEED_LIMIT = 200;

interface PartnerFeedItem {
  name: string;
  /** The product's main photo, null when it has none */
  imageUrl: string | null;
  /** The lowest price a buyer can pick, e.g. `24.00`; null when unpriced */
  price: string | null;
  /** Whether options differ in price, so `price` is a starting price */
  fromPrice: boolean;
  /** ISO 4217 code of the price */
  currency: string;
  /** The Etsy listing, with the partner's code (`?coupon=CODE`) */
  etsyUrl: string;
  category: string | null;
  /** The picked collections the product is in, as the picks name them */
  collections: string[];
}

export interface PartnerFeed {
  live: boolean;
  /** Why the feed is off, for the workspace's own preview */
  offReason: string | null;
  items: PartnerFeedItem[];
}

interface PartnerFeedState {
  organizationId: string;
  live: boolean;
  offReason: string | null;
  /** The code links carry: the live one, else (preview only) any of theirs */
  code: string | null;
}

const ETSY_LISTING_BASE = "https://www.etsy.com/listing/";

const parseUrl = (value: string | null | undefined): URL | null => {
  if (!value) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

const isEtsyHost = (host: string): boolean =>
  host === "etsy.com" || host.endsWith(".etsy.com");

/**
 * An Etsy listing link carrying a coupon code. Keeps the listing's own path,
 * drops its query (Etsy's API adds tracking parameters) and fragment, and
 * falls back to the listing id when the stored link is missing or not Etsy's
 */
export const listingUrlWithCode = (
  listingUrl: string | null | undefined,
  externalId: string,
  code: string | null,
): string => {
  const parsed = parseUrl(listingUrl);
  const url =
    parsed?.protocol === "https:" && isEtsyHost(parsed.hostname)
      ? parsed
      : new URL(`${ETSY_LISTING_BASE}${encodeURIComponent(externalId)}`);

  url.search = "";
  url.hash = "";
  if (code) url.searchParams.set("coupon", code);

  return url.toString();
};

/** A link safe to show on a public page: https only */
const publicImage = (value: unknown): string | null =>
  typeof value === "string" && parseUrl(value)?.protocol === "https:"
    ? value
    : null;

/**
 * Whether a partner's feed is live, and the code its links carry. Null when
 * the partner does not exist
 */
const partnerFeedState = async (
  query: FeedQuery,
  partnerId: string,
): Promise<PartnerFeedState | null> => {
  const [row] = await query(
    `SELECT pa.organization_id,
            pa.status,
            pa.started_on::text AS started_on,
            pa.ended_on::text AS ended_on,
            s.timezone,
            pg.status AS program_status,
            coalesce('partners' = ANY(s.enabled_modules), false) AS partners_on,
            (SELECT rc.code FROM referral_code rc
              WHERE rc.partner_id = pa.id AND rc.channel = 'etsy'
                AND rc.active AND NOT rc.etsy_coupon_pending
              ORDER BY rc.created_at DESC, rc.code LIMIT 1) AS live_code,
            (SELECT rc.code FROM referral_code rc
              WHERE rc.partner_id = pa.id AND rc.channel = 'etsy'
              ORDER BY rc.active DESC, rc.created_at DESC, rc.code
              LIMIT 1) AS any_code
       FROM partner pa
       JOIN partner_program pg ON pg.id = pa.program_id
       LEFT JOIN organization_settings s
         ON s.organization_id = pa.organization_id
      WHERE pa.id = $1`,
    [partnerId],
  );
  if (!row) return null;

  // Dates are the workspace's own days, as the partner's dates were recorded
  const today = localDay(row.timezone as string | null);
  const notStarted = (row.started_on as string) > today;
  const ended = !!row.ended_on && (row.ended_on as string) < today;
  const liveCode = (row.live_code as string | null) ?? null;
  const offReason = !row.partners_on
    ? "Partners is turned off for this workspace"
    : row.program_status !== "active"
      ? "The program is paused"
      : row.status === "paused"
        ? "The partner is paused"
        : row.status === "removed"
          ? "The partner was removed"
          : row.status !== "approved"
            ? "The partner is not approved yet"
            : notStarted
              ? "The partnership has not started yet"
              : ended
                ? "The partnership has ended"
                : !liveCode
                  ? "The partner has no live Etsy code"
                  : null;

  return {
    organizationId: row.organization_id as string,
    live: offReason === null,
    offReason,
    code: liveCode ?? (row.any_code as string | null) ?? null,
  };
};

/**
 * The products a partner's picks resolve to: active, unrestricted products
 * with an active Etsy listing, matched by any pick, by name. Collections and
 * categories match without regard to case or surrounding spaces
 */
const resolvePartnerPicks = async (
  query: FeedQuery,
  state: PartnerFeedState,
  partnerId: string,
): Promise<PartnerFeedItem[]> => {
  const rows = await query(
    `WITH pick AS (
       SELECT kind, lower(value) AS value, product_id
         FROM partner_product_pick
        WHERE partner_id = $1
     )
     SELECT p.name,
            p.image_url,
            l.metadata->'imageUrls'->>0 AS listing_image_url,
            p.category1,
            l.external_id,
            l.metadata->>'url' AS listing_url,
            l.metadata->>'currency' AS currency,
            coalesce(pr.min_price, p.unit_price)::text AS price,
            coalesce(pr.max_price, p.unit_price) > coalesce(pr.min_price, p.unit_price) AS from_price,
            ARRAY(
              SELECT pp.value FROM partner_product_pick pp
               WHERE pp.partner_id = $1 AND pp.kind = 'collection'
                 AND lower(pp.value) IN (
                   SELECT lower(trim(c)) FROM unnest(p.collections) c
                 )
               ORDER BY lower(pp.value)
            ) AS collections
       FROM product p
       JOIN product_external_link l
         ON l.product_id = p.id AND l.provider = 'etsy'
       LEFT JOIN LATERAL (
         SELECT min(coalesce(v.price, p.unit_price)) AS min_price,
                max(coalesce(v.price, p.unit_price)) AS max_price
           FROM product_variant v
          WHERE v.product_id = p.id AND v.is_active
       ) pr ON true
      WHERE p.organization_id = $2
        AND coalesce(p.is_active, false)
        AND NOT coalesce(p.is_restricted, false)
        AND coalesce(l.metadata->>'state', 'active') = 'active'
        AND EXISTS (
          SELECT 1 FROM pick
           WHERE (pick.kind = 'product' AND pick.product_id = p.id)
              OR (pick.kind = 'category'
                  AND pick.value IN (lower(trim(p.category1)), lower(trim(p.category2))))
              OR (pick.kind = 'collection'
                  AND pick.value IN (SELECT lower(trim(c)) FROM unnest(p.collections) c))
        )
      ORDER BY lower(p.name), p.id
      LIMIT ${PARTNER_FEED_LIMIT}`,
    [partnerId, state.organizationId],
  );

  return rows.map((row) => ({
    name: row.name as string,
    imageUrl:
      publicImage(row.image_url) ?? publicImage(row.listing_image_url) ?? null,
    price: (row.price as string | null) ?? null,
    fromPrice: row.from_price === true,
    currency: (row.currency as string | null) || "USD",
    etsyUrl: listingUrlWithCode(
      row.listing_url as string | null,
      row.external_id as string,
      state.code,
    ),
    category: (row.category1 as string | null) ?? null,
    collections: (row.collections as string[] | null) ?? [],
  }));
};

/**
 * A partner's feed. A site reads it empty while the feed is off; the
 * workspace's own preview (`preview`) still lists what the picks resolve to
 */
export const partnerFeed = async (
  query: FeedQuery,
  partnerId: string,
  { preview }: { preview: boolean },
): Promise<PartnerFeed | null> => {
  const state = await partnerFeedState(query, partnerId);
  if (!state) return null;

  if (!state.live && !preview)
    return { live: false, offReason: null, items: [] };

  return {
    live: state.live,
    offReason: preview ? state.offReason : null,
    items: await resolvePartnerPicks(query, state, partnerId),
  };
};
