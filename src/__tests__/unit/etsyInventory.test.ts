import { describe, expect, test } from "bun:test";

import {
  etsyPropertiesOf,
  fromEtsyInventory,
  mergeEtsyProperties,
  readinessStateOf,
  toEtsyInventoryUpdate,
} from "lib/channels/etsy/inventory";

import fox from "../fixtures/etsy/inventory-1423804501.json";
import hummingbird from "../fixtures/etsy/inventory-1594866334.json";
import dna from "../fixtures/etsy/inventory-1619036231.json";

import type { EtsyInventory } from "lib/channels/etsy/types";
import type { ChannelVariant } from "lib/channels/types";

const FOX = fox as EtsyInventory;
const DNA = dna as EtsyInventory;
const HUMMINGBIRD = hummingbird as EtsyInventory;

const HEIGHT = 47626759834;
const COLOR = 200;
const TYPE = 513;

const COLORS = ["Black", "White", "Orange", "Yellow", "Red", "Purple", "Pink", "Green"];

describe("fromEtsyInventory", () => {
  test("maps the fox's sizes to their own SKU and price, shared across colors", () => {
    const variants = fromEtsyInventory(FOX);

    expect(variants).toHaveLength(16);
    const medium = variants.filter((v) => v.options.height === "10.2");
    const small = variants.filter((v) => v.options.height === "6.096");
    expect(medium.map((v) => v.options.color).sort()).toEqual([...COLORS].sort());
    expect(new Set(medium.map((v) => v.sku))).toEqual(new Set(["3DP-FIG-FOX-M"]));
    expect(new Set(small.map((v) => v.sku))).toEqual(new Set(["3DP-FIG-FOX-S"]));
    expect(new Set(medium.map((v) => v.price))).toEqual(new Set([12.99]));
    expect(new Set(small.map((v) => v.price))).toEqual(new Set([8.99]));
  });

  test("maps the DNA twist to a free-form option with its SKU", () => {
    const variants = fromEtsyInventory(DNA);

    expect(variants).toHaveLength(16);
    expect(variants[0]).toEqual({
      sku: "3DP-FIG-DNA-FULL",
      options: { color: "Black", type: "Full Twist" },
      price: 13.99,
      quantity: 990,
      isActive: true,
    });
    expect(
      new Set(variants.filter((v) => v.options.type === "Half Twist").map((v) => v.sku)),
    ).toEqual(new Set(["3DP-FIG-DNA-HALF"]));
  });

  test("keeps one SKU across every color and the enabled state per color", () => {
    const variants = fromEtsyInventory(HUMMINGBIRD);

    expect(variants).toHaveLength(8);
    expect(new Set(variants.map((v) => v.sku))).toEqual(new Set(["3DP-WALL-HUMBRD"]));
    expect(variants.filter((v) => v.isActive).map((v) => v.options.color)).toEqual([
      "Black",
      "White",
    ]);
  });
});

describe("etsyPropertiesOf", () => {
  test("keeps each property's id, scale and value ids", () => {
    const [height, color] = etsyPropertiesOf(FOX);

    expect(height).toMatchObject({
      key: "height",
      propertyId: HEIGHT,
      propertyName: "Height",
      scaleId: 7,
      valueIds: { "10.2": 106091795706, "6.096": 628610461602 },
    });
    expect(color?.propertyId).toBe(COLOR);
    expect(Object.keys(color?.valueIds ?? {})).toHaveLength(8);
  });

  test("merges stored hints under the live ids", () => {
    const merged = mergeEtsyProperties(
      [{ key: "color", propertyId: COLOR, propertyName: "Primary color", scaleId: null, valueIds: { Black: 1 } }],
      [{ key: "color", propertyId: COLOR, propertyName: "Primary color", scaleId: null, valueIds: { Black: 2, Teal: 3 } }],
    );

    expect(merged[0]?.valueIds).toEqual({ Black: 1, Teal: 3 });
  });
});

describe("toEtsyInventoryUpdate", () => {
  test("round-trips the fox inventory with its property ids and on-property rules", () => {
    const body = toEtsyInventoryUpdate(
      fromEtsyInventory(FOX),
      etsyPropertiesOf(FOX),
      readinessStateOf(FOX),
    );

    expect(body.price_on_property).toEqual(FOX.price_on_property);
    expect(body.sku_on_property).toEqual(FOX.sku_on_property);
    expect(body.quantity_on_property).toEqual(FOX.quantity_on_property);
    expect(body.readiness_state_on_property).toEqual([]);
    expect(body.products).toHaveLength(16);
    expect(body.products[0]).toEqual({
      sku: "3DP-FIG-FOX-M",
      property_values: [
        {
          property_id: HEIGHT,
          property_name: "Height",
          scale_id: 7,
          value_ids: [106091795706],
          values: ["10.2"],
        },
        {
          property_id: COLOR,
          property_name: "Primary color",
          value_ids: [49928889190],
          values: ["Black"],
        },
      ],
      offerings: [
        {
          price: 12.99,
          quantity: 999,
          is_enabled: true,
          readiness_state_id: 1402585206200,
        },
      ],
    });
  });

  test("keeps the listing's own on-property choices while they still fit", () => {
    for (const inventory of [FOX, DNA, HUMMINGBIRD]) {
      const body = toEtsyInventoryUpdate(
        fromEtsyInventory(inventory),
        etsyPropertiesOf(inventory),
        undefined,
        inventory,
      );
      expect(body.price_on_property).toEqual(inventory.price_on_property);
      expect(body.sku_on_property).toEqual(inventory.sku_on_property);
      expect(body.quantity_on_property).toEqual(inventory.quantity_on_property);
    }
  });

  test("keeps the listing's property order whatever order the stored options have", () => {
    // jsonb returns keys shortest first, so color comes back before height
    const reordered = fromEtsyInventory(FOX).map((v) => ({
      ...v,
      options: { color: v.options.color!, height: v.options.height! },
    }));

    const body = toEtsyInventoryUpdate(reordered, etsyPropertiesOf(FOX), undefined, FOX);

    expect(body.products[0]?.property_values.map((p) => p.property_id)).toEqual([HEIGHT, COLOR]);
  });

  test("derives the smallest on-property rule without a current choice", () => {
    const body = toEtsyInventoryUpdate(fromEtsyInventory(DNA), etsyPropertiesOf(DNA));

    // DNA prices are equal, so price needs no property; SKU varies by twist
    expect(body.price_on_property).toEqual([]);
    expect(body.sku_on_property).toEqual([TYPE]);
  });

  test("widens a one-property rule when another rule needs every property", () => {
    // Per-color SKUs vary by height and color, so Etsy needs every other rule
    // on no property or on both; price varies by height alone and widens
    const variants = fromEtsyInventory(FOX).map((v) => ({
      ...v,
      sku: `${v.sku}-${v.options.color!.slice(0, 3).toUpperCase()}`,
    }));

    const body = toEtsyInventoryUpdate(variants, etsyPropertiesOf(FOX), undefined, FOX);

    expect(body.sku_on_property).toEqual([HEIGHT, COLOR]);
    expect(body.price_on_property).toEqual([HEIGHT, COLOR]);
    expect(body.quantity_on_property).toEqual([]);
  });

  test("leaves rules on no property alone when another needs every property", () => {
    const variants = fromEtsyInventory(DNA).map((v) => ({
      ...v,
      sku: `${v.sku}-${v.options.color!.slice(0, 3).toUpperCase()}`,
    }));

    const body = toEtsyInventoryUpdate(variants, etsyPropertiesOf(DNA));

    expect(body.sku_on_property).toEqual([COLOR, TYPE]);
    expect(body.price_on_property).toEqual([]);
  });

  test("puts price on the property it varies with", () => {
    const variants = fromEtsyInventory(HUMMINGBIRD).map((v) =>
      v.options.color === "Black" ? { ...v, price: 15.99 } : v,
    );

    const body = toEtsyInventoryUpdate(
      variants,
      etsyPropertiesOf(HUMMINGBIRD),
      undefined,
      HUMMINGBIRD,
    );

    expect(body.price_on_property).toEqual([COLOR]);
    expect(body.sku_on_property).toEqual([]);
  });

  test("maps new options to Primary color and a free-form property", () => {
    const variants: ChannelVariant[] = ["Black", "White"].flatMap((color) =>
      ["Tall", "Shallow"].map((shape) => ({
        sku: `BOWL-${shape.toUpperCase()}`,
        options: { color, shape },
        price: shape === "Tall" ? 18.99 : 13.99,
        quantity: 999,
        isActive: true,
      })),
    );

    const body = toEtsyInventoryUpdate(variants);

    expect(body.products[0]?.property_values).toEqual([
      { property_id: COLOR, property_name: "Primary color", values: ["Black"] },
      { property_id: TYPE, property_name: "Shape", values: ["Tall"] },
    ]);
    expect(body.price_on_property).toEqual([TYPE]);
    expect(body.sku_on_property).toEqual([TYPE]);
  });

  test("a product without options sells as one Etsy product", () => {
    const body = toEtsyInventoryUpdate([
      { sku: "3DP-ONE", options: {}, price: 5, quantity: 3, isActive: true },
    ]);

    expect(body.products).toEqual([
      {
        sku: "3DP-ONE",
        property_values: [],
        offerings: [{ price: 5, quantity: 3, is_enabled: true }],
      },
    ]);
    expect(body.price_on_property).toEqual([]);
  });

  test("refuses a grid with a missing combination", () => {
    const variants = fromEtsyInventory(FOX).slice(1);

    expect(() => toEtsyInventoryUpdate(variants, etsyPropertiesOf(FOX))).toThrow(
      "every combination",
    );
  });

  test("refuses more than two options", () => {
    expect(() =>
      toEtsyInventoryUpdate([
        { sku: null, options: { a: "1", b: "2", c: "3" }, price: 1, quantity: 1, isActive: true },
      ]),
    ).toThrow("2 variation options");
  });
});
