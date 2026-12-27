/**
 * Etsy Open API v3 wire shapes (only the fields Mantle reads or writes)
 * @see https://developers.etsy.com/documentation/reference
 */

type EtsyMoney = {
  amount: number;
  divisor: number;
  currency_code: string;
};

export type EtsyListing = {
  listing_id: number;
  title: string;
  description: string;
  state: string;
  quantity: number;
  url: string | null;
  tags: string[];
  materials: string[];
  price: EtsyMoney;
  shipping_profile_id: number | null;
  return_policy_id: number | null;
  taxonomy_id: number | null;
  who_made: string | null;
  when_made: string | null;
  is_supply: boolean | null;
  readiness_state_id?: number | null;
  shop_section_id?: number | null;
};

/** A shop section: getShopSections results, createShopSection response */
export type EtsyShopSection = {
  shop_section_id: number;
  title: string;
};

export type EtsyImage = { url_fullxfull: string };

export type EtsyPropertyValue = {
  property_id: number;
  property_name: string | null;
  scale_id: number | null;
  value_ids: number[];
  values: string[];
};

type EtsyOffering = {
  price: EtsyMoney;
  quantity: number;
  is_enabled: boolean;
  is_deleted?: boolean;
  readiness_state_id?: number | null;
};

type EtsyProduct = {
  sku: string;
  is_deleted?: boolean;
  offerings: EtsyOffering[];
  property_values: EtsyPropertyValue[];
};

/** getListingInventory response */
export type EtsyInventory = {
  products: EtsyProduct[];
  price_on_property: number[];
  quantity_on_property: number[];
  sku_on_property: number[];
  readiness_state_on_property?: number[];
};

/** updateListingInventory request body */
export type EtsyInventoryUpdate = {
  products: Array<{
    sku: string;
    property_values: Array<{
      property_id: number;
      property_name: string;
      scale_id?: number;
      value_ids?: number[];
      values: string[];
    }>;
    offerings: Array<{
      price: number;
      quantity: number;
      is_enabled: boolean;
      readiness_state_id?: number;
    }>;
  }>;
  price_on_property: number[];
  quantity_on_property: number[];
  sku_on_property: number[];
  readiness_state_on_property: number[];
};

/** How one Mantle option maps onto an Etsy listing property */
export type EtsyOptionProperty = {
  /** Mantle option name, e.g. `color` */
  key: string;
  propertyId: number;
  propertyName: string;
  scaleId: number | null;
  /** Etsy value id by option value */
  valueIds: Record<string, number>;
};

/**
 * Etsy listing fields kept on the product's external link: the long search
 * title (the product's own name stays short), tags, materials, and the ids a
 * listing is created with
 */
export type EtsyLinkMetadata = {
  title?: string;
  tags?: string[];
  materials?: string[];
  shippingProfileId?: number;
  returnPolicyId?: number;
  taxonomyId?: number;
  whoMade?: string;
  whenMade?: string;
  isSupply?: boolean;
  readinessStateId?: number;
  /**
   * Package weight and size, which a calculated shipping profile needs to
   * create a listing. Set per design (from a listing template's channel
   * defaults), never inherited from other listings
   */
  itemWeight?: number;
  itemWeightUnit?: "oz" | "lb" | "g" | "kg";
  itemLength?: number;
  itemWidth?: number;
  itemHeight?: number;
  itemDimensionsUnit?: "in" | "ft" | "mm" | "cm" | "m";
  state?: string;
  url?: string;
  currency?: string;
  imageUrls?: string[];
  properties?: EtsyOptionProperty[];
};

/** A line of a receipt: one listing variation bought in some quantity */
export type EtsyTransaction = {
  transaction_id: number;
  title: string | null;
  sku: string | null;
  quantity: number;
  /** Price of one unit */
  price: EtsyMoney;
};

/** Tracking recorded on a receipt */
export type EtsyReceiptShipment = {
  carrier_name: string | null;
  tracking_code: string | null;
  /** Epoch seconds */
  shipment_notification_timestamp: number | null;
};

/** getShopReceipts result: an order, with its shipping address */
export type EtsyReceipt = {
  receipt_id: number;
  /** e.g. `paid`, `completed`, `open`, `canceled`, `fully refunded` */
  status: string;
  is_paid: boolean;
  is_shipped: boolean;
  /** Epoch seconds */
  created_timestamp: number;
  name: string | null;
  first_line: string | null;
  second_line: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  country_iso: string | null;
  grandtotal?: EtsyMoney | null;
  /**
   * What a coupon took off the receipt. Etsy's API never says which coupon
   * code, only the amount
   */
  discount_amt?: EtsyMoney | null;
  shipments?: EtsyReceiptShipment[] | null;
  transactions: EtsyTransaction[];
};
