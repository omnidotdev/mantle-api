import type { SelectChannelConnection } from "lib/db/schema/channelConnection.table";
import type {
  ChannelOrderShippingAddress,
  ChannelOrderStatus,
} from "lib/db/schema/channelOrder.table";
import type { VariantOptions } from "lib/db/schema/productVariant.table";

/**
 * What a provider needs to call its channel: the stored credentials and the
 * shop. A full channel connection row satisfies it; a read-only run without a
 * connection passes empty credentials
 */
export type ChannelAuth = Pick<
  SelectChannelConnection,
  "credentials" | "externalShopId"
>;

/** One sellable combination of options on a channel listing */
export type ChannelVariant = {
  sku: string | null;
  options: VariantOptions;
  price: number;
  quantity: number;
  isActive: boolean;
};

/** A listing's variants as a channel holds them */
export type ChannelInventory = {
  variants: ChannelVariant[];
  /**
   * Channel-specific inventory facts (e.g. the channel's ids for each option
   * and value), stored on the product's external link
   */
  metadata: Record<string, unknown>;
};

/** A listing as a channel holds it */
export type ChannelListing = {
  externalId: string;
  title: string;
  description: string;
  /** Channel lifecycle state, e.g. `active` or `draft` */
  state: string;
  /** Lowest offered price */
  price: number;
  currency: string;
  quantity: number;
  url: string | null;
  tags: string[];
  imageUrls: string[];
  /** The shop section the listing is in, or null when in none */
  sectionId: string | null;
  /** Produced after the order, so the quantity is capacity rather than stock */
  isMadeToOrder: boolean;
  /**
   * Channel-specific listing fields (search title, taxonomy, shipping
   * profile, ...), stored on the product's external link so the product
   * itself stays channel neutral
   */
  metadata: Record<string, unknown>;
};

/** Listing-level fields to change; omitted fields are left as they are */
export type ChannelListingUpdate = {
  externalId: string;
  title?: string;
  description?: string;
  tags?: string[];
  materials?: string[];
  /** Shop section to move the listing into (a ChannelSection id) */
  sectionId?: string;
};

/** A named group of listings in a channel shop */
export type ChannelSection = { id: string; name: string };

/** A new listing to create as an unpublished draft */
export type ChannelListingDraft = {
  title: string;
  description: string;
  tags: string[];
  imageUrls: string[];
  variants: ChannelVariant[];
  /** Shop section to create the draft in (a ChannelSection id) */
  sectionId?: string;
  /** Channel-specific required fields (taxonomy, shipping profile, ...) */
  metadata: Record<string, unknown>;
};

/** One line of a channel order */
export type ChannelOrderLine = {
  /** The channel's line id (Etsy `transaction_id`) */
  externalId: string;
  sku: string | null;
  quantity: number;
  /** Price of one unit, in the order currency's major unit */
  unitPrice: number;
  title: string | null;
};

/** A paid order as a channel holds it */
export type ChannelOrder = {
  /** The channel's order id (Etsy `receipt_id`) */
  externalId: string;
  status: ChannelOrderStatus;
  placedAt: Date;
  shippingAddress: ChannelOrderShippingAddress | null;
  shippedAt: Date | null;
  carrier: string | null;
  /** The latest shipment's tracking number */
  trackingNumber: string | null;
  /** Every shipment's tracking number on the channel, oldest first */
  trackingNumbers: string[];
  lines: ChannelOrderLine[];
  /** Channel-specific order facts (e.g. currency), never personal data */
  metadata: Record<string, unknown>;
};

/** Tracking for a shipped order */
export type ChannelShipment = { carrier: string; trackingNumber: string };

/**
 * A sales channel (Etsy today). Prices are in the listing currency's major
 * unit; inventory is read and written as a whole, every variant at once
 */
export type ChannelProvider = {
  name: string;
  /** Most tags a listing can carry, when the channel caps them */
  maxTags?: number;
  /**
   * Return the auth with fresh tokens, or the same object when still valid.
   * Called with the connection row locked, so it must finish within a few
   * seconds
   */
  refreshTokenIfNeeded<T extends ChannelAuth>(auth: T): Promise<T>;
  listListings(auth: ChannelAuth): Promise<ChannelListing[]>;
  getListing(auth: ChannelAuth, externalId: string): Promise<ChannelListing>;
  updateListing(auth: ChannelAuth, update: ChannelListingUpdate): Promise<void>;
  getInventory(
    auth: ChannelAuth,
    externalId: string,
  ): Promise<ChannelInventory>;
  /**
   * Replace the listing's inventory with `variants`. `metadata` is the
   * product's external link metadata for this channel (or option hints for a
   * new listing), for channel ids the variants do not carry
   */
  updateInventory(
    auth: ChannelAuth,
    externalId: string,
    variants: ChannelVariant[],
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  /** Channel-specific fields a draft's metadata still lacks to be created */
  missingDraftFields(metadata: Record<string, unknown>): string[];
  /** Create the listing as a draft; never publish it */
  createListing(
    auth: ChannelAuth,
    draft: ChannelListingDraft,
  ): Promise<{ externalId: string; url: string | null }>;
  /** The shop's sections, when the channel has them */
  listSections?(auth: ChannelAuth): Promise<ChannelSection[]>;
  /** Create a shop section; needs `sectionCreateScope` granted */
  createSection?(auth: ChannelAuth, name: string): Promise<ChannelSection>;
  /** OAuth scope creating a section needs, when the channel has one */
  sectionCreateScope?: string;
  /** Paid orders placed since `since`, when the channel has orders */
  listOrders?(auth: ChannelAuth, since: Date): Promise<ChannelOrder[]>;
  /**
   * Mark an order shipped with its tracking, notifying the buyer. `signal`
   * aborts the call, retries included
   */
  markShipped?(
    auth: ChannelAuth,
    externalId: string,
    shipment: ChannelShipment,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /**
   * Tracking numbers of the shipments already on the channel's order, so a
   * shipment the channel applied (though the call that sent it failed) is
   * never sent twice. `signal` aborts the call
   */
  shipmentTrackingNumbers?(
    auth: ChannelAuth,
    externalId: string,
    options?: { signal?: AbortSignal },
  ): Promise<string[]>;
};
