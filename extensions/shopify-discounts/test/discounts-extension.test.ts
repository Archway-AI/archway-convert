import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compileDiscountRulesToFunctionManifest as compile,
  currencyDigits,
  formatMinorUnits,
  parseExactDecimalToMinorUnits,
  type DiscountRule,
} from "@archwayai/convert-functions-bridge";
import {
  cartLinesDiscountsGenerateRun as lines,
  cartDeliveryOptionsDiscountsGenerateRun as delivery,
  discountConfiguration,
  type ShopifyDeliveryOptionsInput,
} from "../src/reference.ts";

const currencyCode = "USD";
const filters = { excludedVariantIds: ["wrap"], excludedTags: ["card"] };
const tier = {
  type: "tiered_spend",
  key: "subtotal",
  currencyCode,
  tiers: [
    { thresholdCents: 1000, label: "Save", rewardType: "percent_discount", discountPercent: 10 },
  ],
} as const;
const shipping = {
  type: "free_shipping",
  key: "shipping",
  thresholdCents: 1000,
  currencyCode,
  ...filters,
} as const;
function fixture(rule: DiscountRule, amount = "10.00"): ShopifyDeliveryOptionsInput {
  const manifest = compile([rule], "shopify_function");
  const config = discountConfiguration(manifest);
  const input = {
    discount: { metafield: { jsonValue: config } },
    cart: {
      cost: { subtotalAmount: { amount: amount === "9.99" ? "29.99" : "30.00", currencyCode } },
      deliveryGroups: [{ id: "A" }, { id: "B" }],
      lines: ["standard", "wrap", "voucher"].map((id, i) => ({
        id: "line-" + id,
        quantity: 1,
        cost: { amountPerQuantity: { amount: i === 0 ? amount : "10.00", currencyCode } },
        merchandise: {
          __typename: "ProductVariant",
          id,
          product: {
            id: "product-" + id,
            hasTags: config.tags.map((tag) => ({ tag, hasTag: i === 2 })),
            inCollections: [],
          },
        },
      })),
    },
  };
  return JSON.parse(JSON.stringify(input));
}
describe("Shopify discount function JSON", () => {
  it("limits filtered order tiers to eligible product lines", () => {
    const rule = { ...tier, ...filters, discountClass: "order" } as const;
    expect(lines(fixture(rule, "9.99"))).toEqual({ operations: [] });
    expect(lines(fixture(rule))).toEqual({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Save",
                targets: [{ cartLine: { id: "line-standard" } }],
                value: { fixedAmount: { amount: "1.00", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    });
  });
  it("emits one clean subtotal award", () => {
    expect(lines(fixture({ ...tier, discountClass: "order" }))).toEqual({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "Save",
                targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                value: { fixedAmount: { amount: "3.00" } },
              },
            ],
          },
        },
      ],
    });
  });
  it("discounts an existing gift only on the line target", () => {
    const input = fixture({
      type: "free_gwp",
      key: "gift",
      message: "Gift",
      currencyCode,
      giftVariantId: "wrap",
      thresholdCents: 1000,
    });
    expect(lines(input)).toMatchObject({
      operations: [
        {
          productDiscountsAdd: {
            candidates: [
              {
                targets: [{ cartLine: { id: "line-wrap" } }],
                value: { fixedAmount: { amount: "10.00" } },
              },
            ],
          },
        },
      ],
    });
    expect(delivery(input)).toEqual({ operations: [] });
  });
  it("uses only eligible spend, honors post-discount totalAmount on combining delivery discounts, and gates discountClasses", () => {
    expect(delivery(fixture(shipping, "9.99"))).toEqual({ operations: [] });
    expect(lines(fixture(shipping))).toEqual({ operations: [] });
    const combining = fixture(shipping, "10.00");
    // Simulate a prior product discount lowering cart.cost.subtotalAmount below sum(amountPerQuantity)
    // and reducing line-wrap to $0.00 post-discount while standard stays $10.00.
    combining.cart.cost.subtotalAmount.amount = "20.00";
    combining.cart.lines[0]!.cost.totalAmount = { amount: "10.00", currencyCode };
    combining.cart.lines[1]!.cost.totalAmount = { amount: "0.00", currencyCode };
    combining.cart.lines[2]!.cost.totalAmount = { amount: "10.00", currencyCode };
    combining.discount.discountClasses = ["SHIPPING"];
    expect(delivery(combining)).toEqual({
      operations: [
        {
          deliveryDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Free shipping",
                targets: [{ deliveryGroup: { id: "A" } }, { deliveryGroup: { id: "B" } }],
                value: { percentage: { value: "100.0" } },
              },
            ],
          },
        },
      ],
    });
    // Discount node registered without SHIPPING class must never emit deliveryDiscountsAdd.
    combining.discount.discountClasses = ["PRODUCT"];
    expect(delivery(combining)).toEqual({ operations: [] });
    // Filtered order tier emits productDiscountsAdd, so an ORDER-only registration gates it out.
    const gated = fixture({ ...tier, ...filters, discountClass: "order" });
    gated.discount.discountClasses = ["ORDER"];
    expect(lines(gated)).toEqual({ operations: [] });
  });
  it("fails closed on missing filters, invalid config, unsafe prices or a kernel error", () => {
    const empty = { operations: [] };
    const input = fixture(shipping);
    for (const metafield of [
      null,
      { jsonValue: {} },
      { jsonValue: { ...compile([shipping], "shopify_function"), digest: "0".repeat(64) } },
    ]) {
      const bad = { ...input, discount: { metafield } };
      expect(delivery(bad)).toEqual(empty);
      expect(lines(bad)).toEqual(empty);
    }
    expect(
      delivery(input, () => {
        throw new Error("trap");
      }),
    ).toEqual(empty);
    input.cart.lines[2]!.merchandise.product.hasTags = [];
    expect(delivery(input)).toEqual(empty);
    expect(lines(fixture(tier, "10.001"))).toEqual(empty);
  });

  it("includes quantity_break requiredTag and requiredCollectionId in query configuration and evaluates matching lines", () => {
    const qbRule: DiscountRule = {
      type: "quantity_break",
      key: "qb-vip",
      message: "Buy 2 save 20%",
      currencyCode,
      requiredTag: "bulk",
      requiredCollectionId: "gid://shopify/Collection/7",
      scope: "per_variant",
      tiers: [{ minQuantity: 2, percentOff: 20 }],
    };
    const manifest = compile([qbRule], "shopify_function");
    const config = discountConfiguration(manifest);
    expect(config.tags).toEqual(["bulk"]);
    expect(config.collectionIds).toEqual(["gid://shopify/Collection/7"]);
    const out = lines({
      discount: { metafield: { jsonValue: config } },
      cart: {
        cost: { subtotalAmount: { amount: "40.00", currencyCode } },
        lines: [
          {
            id: "line-bulk",
            quantity: 2,
            cost: { amountPerQuantity: { amount: "20.00", currencyCode } },
            merchandise: {
              __typename: "ProductVariant",
              id: "v-bulk",
              product: {
                id: "p-bulk",
                hasTags: [{ tag: "bulk", hasTag: true }],
                inCollections: [{ collectionId: "gid://shopify/Collection/7", isMember: true }],
              },
            },
          },
        ],
      },
    });
    expect(out).toEqual({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Buy 2 save 20%",
                targets: [{ cartLine: { id: "line-bulk" } }],
                value: { fixedAmount: { amount: "8.00", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Parity of the native `convert-kernel` WASM Shopify symbols with the TypeScript reference above.

// The extension tsconfig has no DOM lib, so declare the one runtime API this test needs.
declare const WebAssembly: {
  instantiate(bytes: Uint8Array, imports: object): Promise<{ instance: { exports: object } }>;
};
interface KernelExports {
  memory: { buffer: ArrayBuffer };
  alloc(length: number): number;
  dealloc(pointer: number, length: number): void;
  [symbol: string]: unknown;
}
const wasmBytes = readFileSync(
  new URL("../../../packages/rules-engine/wasm/convert_kernel.wasm", import.meta.url),
);
const kernel = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports as KernelExports;

/** Calls `symbol(ptr, len)`; `null` input passes a null pointer with a non-zero length. */
function callWasm(symbol: string, input: string | Uint8Array | null): unknown {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const length = bytes?.length ?? 8;
  const pointer = bytes && length > 0 ? kernel.alloc(length) : 0;
  if (bytes && length > 0) new Uint8Array(kernel.memory.buffer, pointer, length).set(bytes);
  const packed = (kernel[symbol] as (p: number, n: number) => bigint)(pointer, bytes ? length : 8);
  const resultPointer = Number(packed >> 32n);
  const resultLength = Number(packed & 0xffff_ffffn);
  const text = new TextDecoder().decode(
    new Uint8Array(kernel.memory.buffer, resultPointer, resultLength).slice(),
  );
  kernel.dealloc(resultPointer, resultLength);
  if (pointer) kernel.dealloc(pointer, length);
  return JSON.parse(text);
}
const wasmLines = (input: unknown) =>
  callWasm("cartLinesDiscountsGenerateRun", JSON.stringify(input));
const wasmDelivery = (input: unknown) =>
  callWasm("cartDeliveryOptionsDiscountsGenerateRun", JSON.stringify(input));

const CURRENCIES = [
  { code: "USD", prices: ["12.34", "7.50", "20.00"], scale: 100 },
  { code: "JPY", prices: ["1234", "750", "2000"], scale: 1 },
  { code: "KWD", prices: ["12.345", "7.500", "20.000"], scale: 1000 },
] as const;
type Currency = (typeof CURRENCIES)[number];

function cart(
  rules: readonly DiscountRule[],
  { code, prices }: Currency,
  options: { discountClasses?: string[]; post?: boolean } = {},
) {
  const config = discountConfiguration(compile(rules, "shopify_function"));
  const quantities = [2, 3, 1];
  const input = {
    discount: { metafield: { jsonValue: config }, discountClasses: options.discountClasses },
    cart: {
      cost: { subtotalAmount: { amount: prices[0], currencyCode: code } },
      deliveryGroups: [{ id: "group-b" }, { id: "group-a" }],
      lines: ["line-c", "line-a", "line-b"].map((id, i) => ({
        id,
        quantity: quantities[i]!,
        cost: {
          amountPerQuantity: { amount: prices[i]!, currencyCode: code },
          ...(options.post && {
            totalAmount: { amount: i === 1 ? prices[2]! : prices[0], currencyCode: code },
          }),
        },
        merchandise: {
          __typename: "ProductVariant" as const,
          id: `variant-${i}`,
          product: {
            id: `product-${i}`,
            hasTags: config.tags.map((tag) => ({ tag, hasTag: i === 2 })),
            inCollections: config.collectionIds.map((collectionId) => ({
              collectionId,
              isMember: i !== 0,
            })),
          },
        },
      })),
    },
  };
  return JSON.parse(JSON.stringify(input)) as ShopifyDeliveryOptionsInput;
}
/** The same JSON with every object's keys in reverse order. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .toReversed()
        .map(([key, item]) => [key, reverseKeys(item)]),
    );
  return value;
}

function rulesFor({ code, scale }: Currency): Record<string, DiscountRule[]> {
  const unit = scale;
  const gift = {
    type: "free_gwp",
    key: "gift",
    message: "Gift",
    currencyCode: code,
    thresholdCents: 10 * unit,
    giftVariantId: "variant-1",
    customAttributes: [{ key: "source", value: "promo" }],
  } as const;
  const shippingRule = {
    type: "free_shipping",
    key: "ship",
    currencyCode: code,
    thresholdCents: 30 * unit,
  } as const;
  const order = (extra: object) =>
    ({
      type: "tiered_spend",
      key: "tiers",
      currencyCode: code,
      discountClass: "order",
      tiers: [
        {
          thresholdCents: 40 * unit,
          rewardType: "fixed_discount",
          discountCents: 5 * unit,
          label: "Big",
        },
        {
          thresholdCents: 5 * unit,
          rewardType: "percent_discount",
          discountPercent: 12.5,
          label: "Small",
        },
      ],
      ...extra,
    }) as DiscountRule;
  return {
    "percent order tiers with fractional percent, unsorted": [order({})],
    "product class percent tier": [
      order({
        discountClass: "product",
        tiers: [
          {
            thresholdCents: unit,
            rewardType: "percent_discount",
            discountPercent: 33.333333,
            label: "Third",
          },
        ],
      }),
    ],
    "filtered order tier": [order({ excludedVariantIds: ["variant-1"], excludedTags: ["skip"] })],
    "quantity break with default scope": [
      {
        type: "quantity_break",
        key: "qb",
        message: "Bulk",
        currencyCode: code,
        requiredCollectionId: "col-1",
        tiers: [
          { minQuantity: 2, percentOff: 15 },
          { minQuantity: 3, fixedCentsOff: unit },
        ],
      },
    ],
    "quantity break per product unit price": [
      {
        type: "quantity_break",
        key: "qb-unit",
        message: "Unit price",
        currencyCode: code,
        scope: "per_product",
        tiers: [{ minQuantity: 2, fixedUnitPriceCents: 5 * unit }],
      },
    ],
    "free shipping with default message": [shippingRule],
    "free shipping with message": [{ ...shippingRule, message: "Ship it" }],
    "gift with attributes and shipping": [gift, shippingRule],
    "buy x get y fractional percent": [
      {
        type: "bxgy",
        key: "bxgy",
        message: "Buy 2 get 1",
        currencyCode: code,
        buyQuantity: 2,
        getQuantity: 1,
        discountPercent: 33.333333,
      },
    ],
    "fixed price bundle": [
      {
        type: "bundle",
        key: "bundle",
        message: "Two for less",
        currencyCode: code,
        quantity: 2,
        fixedPriceCents: 10 * unit,
        maxUsesPerOrder: 1,
      },
    ],
    "every rule type with a disabled rule": [
      gift,
      shippingRule,
      order({ key: "tiers-b" }),
      { ...shippingRule, key: "off", enabled: false, excludedTag: "never" },
    ],
  };
}

/** Which targets award something for the default cart of each case, in every currency. */
const AWARDS: Record<string, { lines: boolean; delivery: boolean }> = {
  "percent order tiers with fractional percent, unsorted": { lines: true, delivery: false },
  "product class percent tier": { lines: true, delivery: false },
  "filtered order tier": { lines: true, delivery: false },
  "quantity break with default scope": { lines: true, delivery: false },
  "quantity break per product unit price": { lines: true, delivery: false },
  "free shipping with default message": { lines: false, delivery: true },
  "free shipping with message": { lines: false, delivery: true },
  "gift with attributes and shipping": { lines: true, delivery: true },
  "buy x get y fractional percent": { lines: true, delivery: false },
  "fixed price bundle": { lines: true, delivery: false },
  "every rule type with a disabled rule": { lines: true, delivery: true },
};
describe("compiled WASM matches the TypeScript Shopify discount function", () => {
  for (const currency of CURRENCIES) {
    for (const [name, rules] of Object.entries(rulesFor(currency))) {
      it(`${currency.code}: ${name}`, () => {
        const awards = AWARDS[name]!;
        const base = cart(rules, currency);
        // Each positive case must award exactly what it claims, so matching empties cannot hide.
        expect(wasmLines(base)).toEqual(lines(base));
        expect(wasmDelivery(base)).toEqual(delivery(base));
        expect(lines(base).operations.length > 0).toBe(awards.lines);
        expect(delivery(base).operations.length > 0).toBe(awards.delivery);
        for (const options of [{}, { post: true }, { discountClasses: ["PRODUCT", "SHIPPING"] }]) {
          const input = cart(rules, currency, options);
          expect(wasmLines(input)).toEqual(lines(input));
          expect(wasmDelivery(input)).toEqual(delivery(input));
          const shuffled = reverseKeys(input) as ShopifyDeliveryOptionsInput;
          expect(wasmLines(shuffled)).toEqual(lines(input));
          expect(wasmDelivery(shuffled)).toEqual(delivery(input));
        }
      });
    }
  }
  it("produces real discounts and shipping, not only matching empties", () => {
    const [usd] = CURRENCIES;
    const rules = rulesFor(usd);
    const gifted = cart(rules["gift with attributes and shipping"]!, usd, { post: true });
    expect(JSON.stringify(wasmLines(gifted))).toContain("productDiscountsAdd");
    const shipped = cart(rules["free shipping with message"]!, usd, { post: true });
    expect(JSON.stringify(wasmDelivery(shipped))).toContain("deliveryDiscountsAdd");
    const spend = cart(rules["percent order tiers with fractional percent, unsorted"]!, usd);
    expect(JSON.stringify(wasmLines(spend))).toContain("orderDiscountsAdd");
  });
  it("fails closed on a tampered digest, rules, target or non-manifest metafield", () => {
    const empty = { operations: [] };
    const [usd] = CURRENCIES;
    const input = cart(rulesFor(usd)["free shipping with message"]!, usd);
    const config = (
      input.discount.metafield as { jsonValue: { manifest: Record<string, unknown> } }
    ).jsonValue;
    for (const manifest of [
      { ...config.manifest, digest: "0".repeat(64) },
      { ...config.manifest, target: "commerce_wasm" },
      { ...config.manifest, version: 2 },
      { ...config.manifest, extra: true },
      {
        ...config.manifest,
        rules: [{ ...(config.manifest.rules as object[])[0], message: "Tampered" }],
      },
      null,
      {},
    ]) {
      const bad = { ...input, discount: { metafield: { jsonValue: { ...config, manifest } } } };
      expect(wasmLines(bad)).toEqual(empty);
      expect(wasmDelivery(bad)).toEqual(empty);
      expect(lines(bad as never)).toEqual(empty);
    }
  });
  it("fails closed on unsafe prices, other currencies and duplicate lines", () => {
    const empty = { operations: [] };
    const [usd] = CURRENCIES;
    const rules = rulesFor(usd)["free shipping with message"]!;
    for (const mutate of [
      (i: ShopifyDeliveryOptionsInput) =>
        (i.cart.lines[0]!.cost.amountPerQuantity.amount = "1.001"),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.lines[0]!.cost.amountPerQuantity.amount = "-1"),
      (i: ShopifyDeliveryOptionsInput) =>
        (i.cart.lines[0]!.cost.amountPerQuantity.currencyCode = "CAD"),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.cost.subtotalAmount.currencyCode = "ZZZ"),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.lines[1]!.id = i.cart.lines[0]!.id),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.deliveryGroups = []),
    ]) {
      const input = cart(rules, usd);
      mutate(input);
      expect(wasmDelivery(input)).toEqual(empty);
      expect(delivery(input)).toEqual(empty);
    }
  });
  it("fails closed on malformed JSON, empty input and a null pointer", () => {
    const empty = { operations: [] };
    for (const symbol of [
      "cartLinesDiscountsGenerateRun",
      "cartDeliveryOptionsDiscountsGenerateRun",
    ]) {
      for (const input of [
        "{",
        "",
        "null",
        "[]",
        '{"cart":1}',
        new Uint8Array([0xff, 0xfe]),
        null,
      ]) {
        expect(callWasm(symbol, input)).toEqual(empty);
      }
    }
  });
});

interface Row {
  id: string;
  variant: string;
  price: string;
  quantity: number;
  tags?: string[];
}
function rows(rules: readonly DiscountRule[], items: readonly Row[], post = false) {
  const config = discountConfiguration(compile(rules, "shopify_function"));
  const input = {
    discount: { metafield: { jsonValue: config } },
    cart: {
      cost: { subtotalAmount: { amount: "100.00", currencyCode } },
      deliveryGroups: [{ id: "group" }],
      lines: items.map((item) => ({
        id: item.id,
        quantity: item.quantity,
        cost: {
          amountPerQuantity: { amount: item.price, currencyCode },
          ...(post && { totalAmount: { amount: item.price, currencyCode } }),
        },
        merchandise: {
          __typename: "ProductVariant" as const,
          id: item.variant,
          product: {
            id: "product-" + item.variant,
            hasTags: config.tags.map((tag) => ({ tag, hasTag: item.tags?.includes(tag) ?? false })),
            inCollections: [],
          },
        },
      })),
    },
  };
  return JSON.parse(JSON.stringify(input)) as ShopifyDeliveryOptionsInput;
}
const setRule = (extra: object = {}, variantIds = ["v1", "v2"], discountPercent = 10) =>
  ({
    type: "bundle",
    key: "set",
    message: "Set",
    currencyCode,
    variantIds,
    discountPercent,
    ...extra,
  }) as DiscountRule;
const stock: Row[] = [
  { id: "a", variant: "v1", price: "10.00", quantity: 2 },
  { id: "b", variant: "v1", price: "7.50", quantity: 1 },
  { id: "c", variant: "v2", price: "20.00", quantity: 3 },
  { id: "d", variant: "v3", price: "5.25", quantity: 2 },
  { id: "e", variant: "v4", price: "3.00", quantity: 1, tags: ["card"] },
];

const same = (rules: DiscountRule[], awards: boolean, items: Row[] = stock) => {
  for (const post of [false, true]) {
    const input = rows(rules, items, post);
    expect(wasmLines(input)).toEqual(lines(input));
    expect(wasmDelivery(input)).toEqual(delivery(input));
    expect(wasmLines(reverseKeys(input))).toEqual(lines(input));
  }
  const out = wasmLines(rows(rules, items));
  expect(JSON.stringify(out).includes("productDiscountsAdd")).toBe(awards);
  return out;
};

describe("compiled WASM matches the TypeScript distinct-variant bundles", () => {
  const cases: Record<string, [DiscountRule[], boolean]> = {
    "two variants, integer percent": [[setRule()], true],
    "two variants, 12.5%": [[setRule({}, ["v1", "v2"], 12.5)], true],
    "three variants, 33.333333%": [[setRule({}, ["v1", "v2", "v3"], 33.333333)], true],
    "three variants, 0.000001%": [[setRule({}, ["v1", "v2", "v3"], 0.000001)], false],
    "maxUsesPerOrder caps the sets": [[setRule({ maxUsesPerOrder: 1 }, ["v1", "v3"], 15)], true],
    "cheapest units first across lines of one variant": [[setRule({}, ["v1", "v3"], 20)], true],
    excludedTag: [[setRule({ excludedTag: "card" }, ["v1", "v4"])], false],
    excludedTags: [[setRule({ excludedTags: ["card"] }, ["v2", "v4"])], false],
    excludedVariantIds: [[setRule({ excludedVariantIds: ["v2"] })], false],
    "missing variant yields nothing": [[setRule({}, ["v1", "v9"])], false],
    "missing variant does not stop other rules": [
      [setRule({}, ["v1", "v9"]), setRule({ key: "other" }, ["v1", "v2"], 5)],
      true,
    ],
    "gift units are consumed before the bundle": [
      [
        {
          type: "free_gwp",
          key: "gift",
          message: "Gift",
          currencyCode,
          thresholdCents: 1000,
          giftVariantId: "v2",
        },
        setRule({}, ["v2", "v3"], 50),
      ],
      true,
    ],
  };
  for (const [name, [rules, awards]] of Object.entries(cases)) {
    it(name, () => {
      same(rules, awards);
    });
  }
  it("produces real product discounts and honors the set count", () => {
    const out = JSON.stringify(same([setRule()], true));
    expect(out).toContain("productDiscountsAdd");
    expect(JSON.stringify(same([setRule({}, ["v1", "v9"])], false))).toBe('{"operations":[]}');
    const capped = JSON.stringify(same([setRule({ maxUsesPerOrder: 1 }, ["v1", "v3"], 15)], true));
    expect(capped).toContain('"amount":"1.12"');
    expect(capped).toContain('"amount":"0.79"');
  });
});

describe("compiled WASM enforces strict per-type manifest validation", () => {
  const rules = [tier, shipping, setRule()] as DiscountRule[];
  const resign = (mutate: (rules: Record<string, unknown>[]) => void) => {
    const input = rows(rules, stock);
    const metafield = input.discount.metafield;
    if (!metafield) throw new Error("fixture has no metafield");
    const { manifest } = metafield.jsonValue as unknown as {
      manifest: { version: 1; target: string; rules: Record<string, unknown>[]; digest: string };
    };
    mutate(manifest.rules);
    const { version, target } = manifest;
    // Fixture keys already follow the Zod output order, so JSON.stringify matches the digest.
    manifest.digest = createHash("sha256")
      .update(JSON.stringify({ version, target, rules: manifest.rules }))
      .digest("hex");
    return input;
  };
  it("accepts the untouched, re-signed manifest", () => {
    const input = resign(() => {});
    expect(wasmLines(input)).toEqual(lines(input));
    expect(JSON.stringify(wasmLines(input))).toContain("productDiscountsAdd");
  });
  const rejected: Record<string, (r: Record<string, unknown>[]) => void> = {
    "message on tiered_spend": (r) => r.splice(0, 1, { ...r[0]!, message: "Nope" }),
    "giftVariantId on free_shipping": (r) => r.splice(1, 1, { ...r[1]!, giftVariantId: "g" }),
    "quantity on a variantIds bundle": (r) => r.splice(2, 1, { ...r[2]!, quantity: 2 }),
    "unknown field": (r) => r.splice(1, 1, { ...r[1]!, surprise: true }),
    "non-strict combinesWith": (r) => r.splice(0, 1, { ...r[0]!, combinesWith: { x: true } }),
    "padded identifier": (r) => r.splice(2, 1, { ...r[2]!, variantIds: ["v1", " v2"] }),
    "duplicate variantIds": (r) => r.splice(2, 1, { ...r[2]!, variantIds: ["v1", "v1"] }),
    "lowercase currency": (r) => r.splice(1, 1, { ...r[1]!, currencyCode: "usd" }),
    "tier missing its fixed reward": (r) =>
      r.splice(0, 1, {
        ...r[0]!,
        tiers: [{ thresholdCents: 1000, rewardType: "fixed_discount", label: "Save" }],
      }),
    "tier missing its percent reward": (r) =>
      r.splice(0, 1, {
        ...r[0]!,
        tiers: [{ thresholdCents: 1000, rewardType: "percent_discount", label: "Save" }],
      }),
    "unsafe quantity-break threshold beside a valid bundle": (r) =>
      r.push({
        type: "quantity_break",
        key: "qb",
        message: "Bulk",
        currencyCode,
        scope: "per_variant",
        tiers: [{ minQuantity: 9007199254740992, percentOff: 10 }],
      }),
  };
  for (const [name, mutate] of Object.entries(rejected)) {
    it(`rejects ${name} even with a valid digest`, () => {
      const input = resign(mutate);
      expect(wasmLines(input)).toEqual({ operations: [] });
      expect(wasmDelivery(input)).toEqual({ operations: [] });
      expect(lines(input)).toEqual({ operations: [] });
      expect(delivery(input)).toEqual({ operations: [] });
    });
  }
});

describe("compiled WASM matches the TypeScript on ISO-4217 currencies", () => {
  const source = readFileSync(
    new URL("../../../crates/convert-kernel/src/shopify_abi.rs", import.meta.url),
    "utf8",
  );
  const codes = /const CURRENCIES: &str = "([A-Z]+)";/.exec(source)![1]!.match(/.{3}/g)!;
  const exponents = /const DIGITS: &str = "(\d+)";/.exec(source)![1]!;
  // No exclusion filters: `solo` carries no tag data, which filters would require.
  const plainShipping = {
    type: "free_shipping",
    key: "shipping",
    thresholdCents: 1000,
    currencyCode,
  } as const;
  const solo = (rule: DiscountRule, code: string, amount: string, perUnit = amount) => {
    const config = discountConfiguration(compile([rule], "shopify_function"));
    return JSON.parse(
      JSON.stringify({
        discount: { metafield: { jsonValue: config } },
        cart: {
          cost: { subtotalAmount: { amount, currencyCode: code } },
          deliveryGroups: [{ id: "g" }],
          lines: [
            {
              id: "only",
              quantity: 1,
              cost: { amountPerQuantity: { amount: perUnit, currencyCode: code } },
              merchandise: {
                __typename: "ProductVariant",
                id: "v",
                product: { id: "p", hasTags: [], inCollections: [] },
              },
            },
          ],
        },
      }),
    ) as ShopifyDeliveryOptionsInput;
  };

  it("shares one 165-code table between TypeScript and Rust", () => {
    expect(codes).toHaveLength(165);
    expect(exponents).toHaveLength(165);
    for (const [i, code] of codes.entries()) {
      expect(currencyDigits(code), code).toBe(Number(exponents[i]));
    }
    for (const [code, digits] of [
      ["IDR", 2],
      ["HUF", 2],
      ["COP", 2],
      ["AFN", 2],
      ["ALL", 2],
      ["CLF", 4],
      ["UYI", 0],
      ["UYW", 4],
      ["USD", 2],
      ["JPY", 0],
      ["KWD", 3],
    ] as const) {
      expect(currencyDigits(code), code).toBe(digits);
    }
    for (const bad of ["", "usd", "US", "USDX", "ZZZ", "XXX", " USD", "USD "]) {
      expect(() => currencyDigits(bad), bad).toThrow("Invalid ISO-4217 currency code");
    }
  });
  it("formats and parses exact minor units for every code and rejects the others", () => {
    for (const [i, code] of codes.entries()) {
      const digits = Number(exponents[i]);
      const rule = {
        type: "tiered_spend",
        key: "t",
        currencyCode: code,
        discountClass: "order",
        tiers: [
          { thresholdCents: 0, rewardType: "fixed_discount", discountCents: 100, label: "S" },
        ],
      } as DiscountRule;
      const input = solo(rule, code, formatMinorUnits(100_000, code));
      const amount = digits ? (100 / 10 ** digits).toFixed(digits) : "100";
      const expected = {
        operations: [
          {
            orderDiscountsAdd: {
              selectionStrategy: "FIRST",
              candidates: [
                {
                  message: "S",
                  targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                  value: { fixedAmount: { amount } },
                },
              ],
            },
          },
        ],
      };
      expect(lines(input), code).toEqual(expected);
      expect(wasmLines(input), code).toEqual(expected);
      // One digit too many, or too few for a fractional price, never parses.
      const long = formatMinorUnits(100_000, code) + (digits ? "1" : ".1");
      expect(
        wasmLines({
          ...input,
          cart: { ...input.cart, cost: { subtotalAmount: { amount: long, currencyCode: code } } },
        }),
        code,
      ).toEqual({ operations: [] });
    }
    for (const bad of ["usd", "ZZZ", "XXX", "US"]) {
      const input = solo(plainShipping, "USD", "10.00");
      input.cart.cost.subtotalAmount.currencyCode = bad;
      expect(wasmDelivery(input), bad).toEqual({ operations: [] });
      expect(delivery(input), bad).toEqual({ operations: [] });
    }
  });
  it("qualifies IDR 10 for a 500-minor-unit threshold like the TypeScript", () => {
    // ICU displays IDR without decimals, which would make "10" only 10 minor units.
    const rule = { ...plainShipping, currencyCode: "IDR", thresholdCents: 500 } as DiscountRule;
    const input = solo(rule, "IDR", "10");
    const expected = {
      operations: [
        {
          deliveryDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Free shipping",
                targets: [{ deliveryGroup: { id: "g" } }],
                value: { percentage: { value: "100.0" } },
              },
            ],
          },
        },
      ],
    };
    expect(wasmDelivery(input)).toEqual(expected);
    expect(delivery(input)).toEqual(expected);
  });
});

describe("compiled WASM matches the TypeScript on equivalent and malformed JSON", () => {
  const empty = { operations: [] };
  const lone = "\\ud800";
  /** Edits the exact JSON text, which `JSON.stringify` would normalise (`10.0` becomes `10`). */
  const spelled = (symbol: string, input: unknown, edits: [string, string][]) => {
    let text = JSON.stringify(input);
    for (const [from, to] of edits) {
      expect(text).toContain(from);
      text = text.replace(from, to);
    }
    return callWasm(symbol, text);
  };

  /** A free-shipping rule that qualifies on every cart, so a mutation can only remove the award. */
  const shippingControl = () =>
    rows(
      [{ ...shipping, thresholdCents: 0, excludedTags: undefined, excludedVariantIds: undefined }],
      stock,
    );
  it("accepts integers spelled 10.0, 1.0, -0.0 and 1e1", () => {
    const bundle = rows([setRule()], stock);
    const expected = lines(bundle);
    expect(expected.operations).not.toEqual([]);
    const sym = "cartLinesDiscountsGenerateRun";
    expect(spelled(sym, bundle, [['"discountPercent":10', '"discountPercent":10.0']])).toEqual(
      expected,
    );
    expect(spelled(sym, bundle, [['"discountPercent":10', '"discountPercent":1e1']])).toEqual(
      expected,
    );
    const whole = JSON.stringify(bundle).replaceAll('"quantity":2,', '"quantity":2.0,');
    expect(whole).toContain('"quantity":2.0,');
    expect(callWasm(sym, whole)).toEqual(expected);
    const free = rows(
      [{ ...shipping, thresholdCents: 0, excludedTags: undefined, excludedVariantIds: undefined }],
      stock,
    );
    const shipped = delivery(free);
    expect(shipped.operations).not.toEqual([]);
    expect(
      spelled("cartDeliveryOptionsDiscountsGenerateRun", free, [
        ['"thresholdCents":0', '"thresholdCents":-0.0'],
      ]),
    ).toEqual(shipped);
  });
  /** Re-signs the manifest after editing its exact JSON text, so only the edit can be at fault. */
  const resigned = (input: ShopifyDeliveryOptionsInput, from: string, to: string) => {
    const { manifest } = (
      input.discount.metafield as { jsonValue: { manifest: Record<string, unknown> } }
    ).jsonValue;
    const { digest: _digest, ...payload } = manifest;
    const original = JSON.stringify(payload);
    expect(original).toContain(from);
    const digest = createHash("sha256").update(original.replace(from, to)).digest("hex");
    return JSON.stringify(input)
      .replace(/"digest":"[0-9a-f]{64}"/, `"digest":"${digest}"`)
      .replace(from, to);
  };
  const spend30 = (percent: number, id = "a") =>
    rows(
      [
        {
          type: "tiered_spend",
          key: "tiers",
          currencyCode,
          discountClass: "order",
          tiers: [
            {
              thresholdCents: 1000,
              rewardType: "percent_discount",
              discountPercent: percent,
              label: "Save",
            },
          ],
        } as DiscountRule,
      ],
      [{ id, variant: "v1", price: "30.00", quantity: 1 }],
    );
  it("awards a signed 10.5% tier exactly, and rejects non-integral raw numbers", () => {
    const sym = "cartLinesDiscountsGenerateRun";
    const input = spend30(10.5);
    expect(JSON.stringify(lines(input))).toContain('"amount":"3.15"');
    expect(wasmLines(input)).toEqual(lines(input));
    // A re-signed raw 1000.5 threshold and a raw 1.5 quantity are the only faults.
    expect(
      callWasm(sym, resigned(input, '"thresholdCents":1000', '"thresholdCents":1000.5')),
    ).toEqual(empty);
    expect(
      callWasm(sym, JSON.stringify(input).replace('"quantity":1,', '"quantity":1.5,')),
    ).toEqual(empty);
    const bundle = rows([setRule()], stock);
    expect(
      callWasm(sym, JSON.stringify(bundle).replace('"quantity":2,', '"quantity":1.5,')),
    ).toEqual(empty);
    const parsed = JSON.parse(JSON.stringify(bundle)) as ShopifyDeliveryOptionsInput;
    parsed.cart.lines[0]!.quantity = 1.5;
    expect(lines(parsed)).toEqual(empty);
  });
  it("treats U+0085 as a usable id and U+FEFF as blank, in both implementations", () => {
    const usable = spend30(10.5, "\u0085");
    expect(JSON.stringify(lines(usable))).toContain('"amount":"3.15"');
    expect(wasmLines(usable)).toEqual(lines(usable));
    const blank = spend30(10.5, "\ufeff");
    expect(lines(blank)).toEqual(empty);
    expect(wasmLines(blank)).toEqual(empty);
  });
  it("rejects lone surrogates in line and delivery group ids in both implementations", () => {
    const bundle = rows([setRule()], stock);
    expect(lines(bundle).operations).not.toEqual([]);
    bundle.cart.lines[0]!.id = "\ud800";
    expect(lines(bundle)).toEqual(empty);
    expect(wasmLines(bundle)).toEqual(empty);
    const control = shippingControl();
    expect(delivery(control).operations).not.toEqual([]);
    control.cart.deliveryGroups[0]!.id = "\ud800";
    expect(delivery(control)).toEqual(empty);
    expect(wasmDelivery(control)).toEqual(empty);
  });
  it("parses noncanonical 19-digit floats exactly", () => {
    const input = rows([setRule({}, ["v1", "v2"], 10.000002)], stock);
    const expected = lines(input);
    expect(expected.operations).not.toEqual([]);
    expect(
      spelled("cartLinesDiscountsGenerateRun", input, [
        ['"discountPercent":10.000002', '"discountPercent":10.00000200000000065'],
      ]),
    ).toEqual(expected);
  });
  it("fails closed on malformed filter data and blank identifiers", () => {
    const control = shippingControl();
    expect(delivery(control).operations).toEqual([
      expect.objectContaining({
        deliveryDiscountsAdd: expect.objectContaining({
          candidates: [expect.objectContaining({ value: { percentage: { value: "100.0" } } })],
        }),
      }),
    ]);
    expect(wasmDelivery(control)).toEqual(delivery(control));
    expect(lines(rows([setRule()], stock)).operations).not.toEqual([]);
    for (const mutate of [
      (i: ShopifyDeliveryOptionsInput) =>
        Object.assign(i.cart.lines[0]!.merchandise.product, { hasTags: {} }),
      (i: ShopifyDeliveryOptionsInput) =>
        Object.assign(i.cart.lines[0]!.merchandise.product, { hasTags: [null] }),
      (i: ShopifyDeliveryOptionsInput) =>
        Object.assign(i.cart.lines[0]!.merchandise.product, { inCollections: 123 }),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.lines[0]!.id = " "),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.lines[0]!.merchandise.id = " "),
      (i: ShopifyDeliveryOptionsInput) => (i.cart.deliveryGroups[0]!.id = " "),
    ]) {
      const label = mutate.toString();
      const input = rows([setRule()], stock);
      const ship = shippingControl();
      mutate(input);
      mutate(ship);
      // Delivery group ids are not part of a lines run.
      if (!label.includes("deliveryGroups"))
        expect(wasmLines(input), "wasm lines " + label).toEqual(empty);
      expect(wasmDelivery(ship), "wasm delivery " + label).toEqual(empty);
      expect(delivery(ship), "ts delivery " + label).toEqual(empty);
    }
  });
  it("rejects a blank product id in Rust where the reference never reads it", () => {
    // The unfiltered bundle never inspects `product.id` in TypeScript, but Rust rejects any
    // blank supplied value uniformly. Product filters and per_product grouping do read it.
    const input = rows([setRule()], stock);
    expect(lines(input).operations).not.toEqual([]);
    input.cart.lines[0]!.merchandise.product.id = " ";
    expect(wasmLines(input)).toEqual(empty);
    expect(wasmDelivery(input)).toEqual(empty);
  });
  it("sums 1,025 zero-price lines of SAFE units without overflowing", () => {
    const zero = Array.from({ length: 1025 }, (_, i) => ({
      id: `z${String(i).padStart(4, "0")}`,
      variant: "v1",
      price: "0.00",
      quantity: Number.MAX_SAFE_INTEGER,
    }));
    const input = rows(
      [setRule({ maxUsesPerOrder: 1 })],
      [...zero, { id: "b", variant: "v2", price: "10.00", quantity: 1 }],
    );
    expect(JSON.stringify(wasmLines(input))).toContain('"amount":"1.00"');
  });
  it("accepts supplementary-plane text and rejects lone surrogates", () => {
    const emoji = rows([setRule({ message: "😀 Set" })], stock);
    expect(lines(emoji).operations).not.toEqual([]);
    expect(wasmLines(emoji)).toEqual(lines(emoji));
    expect(() => compile([setRule({ message: "\ud800" })], "shopify_function")).toThrow();
    // Sign the escaped text so only the surrogate, not the digest, can be at fault.
    const valid = rows([setRule({ message: "Set" })], stock);
    const { manifest } = (
      valid.discount.metafield as { jsonValue: { manifest: Record<string, unknown> } }
    ).jsonValue;
    const { digest: _digest, ...payload } = manifest;
    const body = JSON.stringify(payload).replace('"message":"Set"', `"message":"${lone}"`);
    expect(body).toContain(lone);
    const digest = createHash("sha256").update(body).digest("hex");
    const text = JSON.stringify(valid)
      .replace(/"digest":"[0-9a-f]{64}"/, `"digest":"${digest}"`)
      .replace('"message":"Set"', `"message":"${lone}"`);
    expect(callWasm("cartLinesDiscountsGenerateRun", text)).toEqual(empty);
  });
  it("matches canonical parseExactDecimalToMinorUnits and WASM on float traps, ISO exponents and overflow", () => {
    const runOne = (code: string, amount: string, thresholdCents: number) => {
      const rule: DiscountRule = {
        type: "free_shipping",
        key: "ship",
        currencyCode: code,
        thresholdCents,
      };
      const config = discountConfiguration(compile([rule], "shopify_function"));
      const input: ShopifyDeliveryOptionsInput = {
        discount: { metafield: { jsonValue: config } },
        cart: {
          cost: { subtotalAmount: { amount, currencyCode: code } },
          deliveryGroups: [{ id: "g" }],
          lines: [
            {
              id: "l1",
              quantity: 1,
              cost: { amountPerQuantity: { amount, currencyCode: code } },
              merchandise: {
                __typename: "ProductVariant",
                id: "v1",
                product: { id: "p1", hasTags: [], inCollections: [] },
              },
            },
          ],
        },
      };
      return { ts: delivery(input), wasm: wasmDelivery(input) };
    };
    for (const [code, amount, expectedMinor] of [
      ["USD", "19.99", 1999],
      ["JPY", "9007199254740991", Number.MAX_SAFE_INTEGER],
      ["KRW", "50000", 50000],
      ["VND", "250000", 250000],
      ["BHD", "1.005", 1005],
      ["KWD", "35.855", 35855],
      ["OMR", "12.345", 12345],
      ["TND", "4.500", 4500],
      ["JOD", "9.999", 9999],
      ["CLF", "1.2345", 12345],
      ["UYW", "2.0005", 20005],
      ["IDR", "15000.50", 1500050],
      ["HUF", "1200.25", 120025],
      ["COP", "4000.10", 400010],
    ] as const) {
      expect(parseExactDecimalToMinorUnits(amount, code), `${code} ${amount}`).toBe(expectedMinor);
      const { ts, wasm } = runOne(code, amount, expectedMinor);
      expect(ts.operations, `${code} ${amount}`).toHaveLength(1);
      expect(wasm, `${code} ${amount}`).toEqual(ts);
    }
    for (const [code, bad] of [
      ["USD", "1.005"],
      ["USD", "35.855"],
      ["USD", String(0.1 + 0.2)],
      ["USD", "-1.00"],
      ["USD", "90071992547409.92"],
      ["JPY", "9007199254740992"],
      ["JPY", "100.5"],
    ] as const) {
      expect(parseExactDecimalToMinorUnits(bad, code)).toBeUndefined();
      const { ts, wasm } = runOne(code, bad, 1);
      expect(ts, `${code} ${bad}`).toEqual(empty);
      expect(wasm, `${code} ${bad}`).toEqual(empty);
    }
  });
});
