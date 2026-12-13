import {
  ETSY_TOKEN_URL,
  EtsyApiError,
  etsyKeystring,
  etsyRequest,
  shopIdOf,
} from "./api";
import {
  etsyPropertiesOf,
  fromEtsyInventory,
  mergeEtsyProperties,
  readinessStateOf,
  toEtsyInventoryUpdate,
} from "./inventory";
import { listOrders, markShipped, shipmentTrackingNumbers } from "./orders";

import type {
  ChannelAuth,
  ChannelListing,
  ChannelListingDraft,
  ChannelProvider,
  ChannelSection,
  ChannelVariant,
} from "../types";
import type {
  EtsyImage,
  EtsyInventory,
  EtsyLinkMetadata,
  EtsyListing,
  EtsyShopSection,
} from "./types";

// Refresh 5 minutes before expiry
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * Longest a token refresh may take. It runs while the connection row is
 * locked, so it must end well inside the database's 10s idle-in-transaction
 * and statement timeouts
 */
const TOKEN_REFRESH_TIMEOUT_MS = 5_000;

const PAGE_LIMIT = 100;

/** Etsy keeps at most 10 images per listing */
const MAX_IMAGES = 10;
const MAX_TITLE_LENGTH = 140;
const MAX_TAGS = 13;
const MAX_TAG_LENGTH = 20;

type EtsyCredentials = {
  accessToken?: string;
  refreshToken?: string;
  /** Epoch milliseconds; older connections stored an ISO string */
  expiresAt?: number | string;
};

/** Token expiry as epoch milliseconds, whichever form it was stored in */
const expiresAtMs = (value: EtsyCredentials["expiresAt"]): number | null => {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
};

const toTags = (tags: string[] = []): string[] =>
  tags
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0 && tag.length <= MAX_TAG_LENGTH)
    .slice(0, MAX_TAGS);

/** Etsy listing fields Mantle keeps on the product's external link */
const linkMetadataOf = (
  listing: EtsyListing,
  imageUrls: string[],
): EtsyLinkMetadata => ({
  title: listing.title,
  tags: listing.tags,
  materials: listing.materials,
  shippingProfileId: listing.shipping_profile_id ?? undefined,
  returnPolicyId: listing.return_policy_id ?? undefined,
  taxonomyId: listing.taxonomy_id ?? undefined,
  whoMade: listing.who_made ?? undefined,
  whenMade: listing.when_made ?? undefined,
  isSupply: listing.is_supply ?? undefined,
  readinessStateId: listing.readiness_state_id ?? undefined,
  state: listing.state,
  url: listing.url ?? undefined,
  currency: listing.price.currency_code,
  imageUrls,
});

const toChannelListing = (
  listing: EtsyListing,
  imageUrls: string[],
): ChannelListing => ({
  externalId: String(listing.listing_id),
  title: listing.title,
  description: listing.description,
  state: listing.state,
  price: listing.price.amount / listing.price.divisor,
  currency: listing.price.currency_code,
  quantity: listing.quantity,
  url: listing.url,
  tags: listing.tags,
  imageUrls,
  sectionId:
    listing.shop_section_id !== null && listing.shop_section_id !== undefined
      ? String(listing.shop_section_id)
      : null,
  isMadeToOrder: listing.when_made === "made_to_order",
  metadata: linkMetadataOf(listing, imageUrls),
});

const fetchImageUrls = async (
  auth: ChannelAuth,
  listingId: string | number,
): Promise<string[]> => {
  const { results } = await etsyRequest<{ results: EtsyImage[] }>(
    auth,
    "getListingImages",
    `/listings/${listingId}/images`,
  );
  return (results ?? []).map((image) => image.url_fullxfull);
};

const fetchInventory = (auth: ChannelAuth, externalId: string) =>
  etsyRequest<EtsyInventory>(
    auth,
    "getListingInventory",
    `/listings/${externalId}/inventory`,
  );

/** Upload one image (fetched from `url`) to a listing at `rank` */
const uploadImage = async (
  auth: ChannelAuth,
  listingId: string,
  url: string,
  rank: number,
): Promise<void> => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download image ${url}`);

  const form = new FormData();
  const name = new URL(url).pathname.split("/").pop() || `image-${rank}.jpg`;
  form.append("image", await res.blob(), name);
  form.append("rank", String(rank));

  await etsyRequest(
    auth,
    "uploadListingImage",
    `/shops/${shopIdOf(auth)}/listings/${listingId}/images`,
    { method: "POST", form },
  );
};

const updateInventory: ChannelProvider["updateInventory"] = async (
  auth,
  externalId,
  variants,
  metadata = {},
) => {
  const hints = metadata as EtsyLinkMetadata;
  const current = await fetchInventory(auth, externalId);

  const body = toEtsyInventoryUpdate(
    variants,
    mergeEtsyProperties(etsyPropertiesOf(current), hints.properties),
    readinessStateOf(current) ?? hints.readinessStateId,
    current,
  );

  await etsyRequest(
    auth,
    "updateListingInventory",
    `/listings/${externalId}/inventory`,
    { method: "PUT", json: body },
  );
};

/** Fields createDraftListing requires that only the channel knows */
const REQUIRED_DRAFT_FIELDS = [
  "whoMade",
  "whenMade",
  "taxonomyId",
  "shippingProfileId",
  "readinessStateId",
] as const satisfies ReadonlyArray<keyof EtsyLinkMetadata>;

/** Which channel-specific fields a draft is still missing */
const missingDraftFields = (metadata: Record<string, unknown>): string[] =>
  REQUIRED_DRAFT_FIELDS.filter(
    (field) => metadata[field] === undefined || metadata[field] === null,
  );

/** The draft's package weight and size in Etsy's field names, where set */
const packageFieldsOf = (
  metadata: EtsyLinkMetadata,
): Record<string, number | string> => {
  const fields: Record<string, number | string | undefined> = {
    item_weight: metadata.itemWeight,
    item_weight_unit: metadata.itemWeightUnit,
    item_length: metadata.itemLength,
    item_width: metadata.itemWidth,
    item_height: metadata.itemHeight,
    item_dimensions_unit: metadata.itemDimensionsUnit,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Record<string, number | string>;
};

const createListing = async (
  auth: ChannelAuth,
  draft: ChannelListingDraft,
): Promise<{ externalId: string; url: string | null }> => {
  const metadata = draft.metadata as EtsyLinkMetadata;
  const missing = missingDraftFields(draft.metadata);
  if (missing.length > 0) {
    throw new Error(`Etsy draft is missing ${missing.join(", ")}`);
  }
  if (draft.variants.length === 0) {
    throw new Error("Etsy draft needs at least one variant");
  }

  const prices = draft.variants.map((variant) => variant.price);
  const quantities = draft.variants
    .filter((variant) => variant.isActive)
    .map((variant) => variant.quantity);

  // Created as a draft only: publishing charges a listing fee, so activation
  // stays a deliberate step in Etsy
  const listing = await etsyRequest<EtsyListing>(
    auth,
    "createDraftListing",
    `/shops/${shopIdOf(auth)}/listings`,
    {
      method: "POST",
      json: {
        type: "physical",
        title: draft.title.slice(0, MAX_TITLE_LENGTH),
        description: draft.description,
        price: Math.min(...prices),
        quantity: Math.max(1, ...quantities),
        who_made: metadata.whoMade,
        when_made: metadata.whenMade,
        taxonomy_id: metadata.taxonomyId,
        shipping_profile_id: metadata.shippingProfileId,
        readiness_state_id: metadata.readinessStateId,
        ...(metadata.returnPolicyId !== undefined
          ? { return_policy_id: metadata.returnPolicyId }
          : {}),
        ...packageFieldsOf(metadata),
        is_supply: metadata.isSupply ?? false,
        materials: metadata.materials ?? [],
        tags: toTags(draft.tags),
        ...(draft.sectionId !== undefined
          ? { shop_section_id: Number(draft.sectionId) }
          : {}),
      },
    },
  );

  const externalId = String(listing.listing_id);

  for (const [index, url] of draft.imageUrls.slice(0, MAX_IMAGES).entries()) {
    await uploadImage(auth, externalId, url, index + 1);
  }

  await updateInventory(auth, externalId, draft.variants, draft.metadata);

  return { externalId, url: listing.url };
};

const toChannelSection = (section: EtsyShopSection): ChannelSection => ({
  id: String(section.shop_section_id),
  name: section.title,
});

const etsyProvider: ChannelProvider = {
  name: "etsy",
  maxTags: MAX_TAGS,
  sectionCreateScope: "shops_w",

  async refreshTokenIfNeeded(auth) {
    const credentials = auth.credentials as EtsyCredentials;

    // A read-only run without OAuth has nothing to refresh
    if (!credentials.refreshToken) return auth;

    const expiresAt = expiresAtMs(credentials.expiresAt);
    if (expiresAt !== null && expiresAt - Date.now() > TOKEN_REFRESH_BUFFER_MS)
      return auth;

    const res = await fetch(ETSY_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: etsyKeystring(),
        refresh_token: credentials.refreshToken,
      }),
      signal: AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
    });

    if (!res.ok) throw new EtsyApiError("token refresh", res.status);

    const data = (await res.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };

    return {
      ...auth,
      credentials: {
        ...auth.credentials,
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: Date.now() + data.expires_in * 1000,
      },
    };
  },

  async listListings(auth) {
    const shopId = shopIdOf(auth);
    const hasOAuth = !!(auth.credentials as EtsyCredentials).accessToken;
    // The shop-owner endpoint needs OAuth; the public one lists active
    // listings with the API key alone
    const path = hasOAuth
      ? `/shops/${shopId}/listings?state=active`
      : `/shops/${shopId}/listings/active?`;

    const listings: EtsyListing[] = [];
    for (let offset = 0; ; offset += PAGE_LIMIT) {
      const page = await etsyRequest<{ count: number; results: EtsyListing[] }>(
        auth,
        "getListingsByShop",
        `${path}${hasOAuth ? "&" : ""}limit=${PAGE_LIMIT}&offset=${offset}`,
      );
      listings.push(...page.results);
      if (page.results.length === 0 || listings.length >= page.count) break;
    }

    const result: ChannelListing[] = [];
    for (const listing of listings) {
      result.push(
        toChannelListing(
          listing,
          await fetchImageUrls(auth, listing.listing_id),
        ),
      );
    }
    return result;
  },

  async getListing(auth, externalId) {
    const listing = await etsyRequest<EtsyListing>(
      auth,
      "getListing",
      `/listings/${externalId}`,
    );
    return toChannelListing(listing, await fetchImageUrls(auth, externalId));
  },

  async updateListing(auth, update) {
    const body: Record<string, unknown> = {};
    if (update.title !== undefined) {
      body.title = update.title.slice(0, MAX_TITLE_LENGTH);
    }
    if (update.description !== undefined) body.description = update.description;
    if (update.tags !== undefined) body.tags = toTags(update.tags);
    if (update.materials !== undefined) body.materials = update.materials;
    if (update.sectionId !== undefined) {
      body.shop_section_id = Number(update.sectionId);
    }

    // Price, quantity and SKU live in the inventory (updateInventory); Etsy
    // ignores them here
    await etsyRequest(
      auth,
      "updateListing",
      `/shops/${shopIdOf(auth)}/listings/${update.externalId}`,
      { method: "PATCH", json: body },
    );
  },

  async getInventory(auth, externalId) {
    const inventory = await fetchInventory(auth, externalId);
    const readinessStateId = readinessStateOf(inventory);
    const metadata: EtsyLinkMetadata = {
      properties: etsyPropertiesOf(inventory),
      ...(readinessStateId !== undefined ? { readinessStateId } : {}),
    };
    return {
      variants: fromEtsyInventory(inventory) satisfies ChannelVariant[],
      metadata,
    };
  },

  updateInventory,
  createListing,
  missingDraftFields,

  async listSections(auth) {
    const { results } = await etsyRequest<{ results: EtsyShopSection[] }>(
      auth,
      "getShopSections",
      `/shops/${shopIdOf(auth)}/sections`,
    );
    return (results ?? []).map(toChannelSection);
  },

  // Needs the shops_w scope, which channel-connect requests
  async createSection(auth, name) {
    const section = await etsyRequest<EtsyShopSection>(
      auth,
      "createShopSection",
      `/shops/${shopIdOf(auth)}/sections`,
      { method: "POST", json: { title: name } },
    );
    return toChannelSection(section);
  },

  listOrders,
  markShipped,
  shipmentTrackingNumbers,
};

export default etsyProvider;
