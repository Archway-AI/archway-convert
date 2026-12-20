import { describe, expect, it } from "vitest";
import type { CartContext } from "@archwayai/convert-rules-engine";
import { BlockSchema } from "@archwayai/convert-config/schema";
import {
  compileDiscountRulesToFunctionManifest as compile,
  parseFunctionManifest,
  profileDiscountRules,
  commerceInput,
  evaluateDiscounts,
  evaluateKernelDiscount,
  formatCommerceFunctionOutput,
  formatMinorUnits,
  formatShopifyFunctionOutput,
  fromKernelDiscountOutput,
  runCommerceFunction,
  runShopifyFunction,
  runShopifyDeliveryFunction,
  wasmDiscount,
  planShopifyDiscountSync,
  toKernelDiscountInput,
  type DiscountRule,
  type KernelDiscountInput,
  type ShopifyFunctionOutput,
} from "../src/index.ts";

type Item = [variantId: string, quantity: number, unitPriceCents: number, lineId?: string];
function cart(...items: Item[]): CartContext {
  const lines = items.map(([variantId, quantity, unitPriceCents, lineId], i) => ({
    variantId,
    quantity,
    unitPriceCents,
    productId: variantId,
    lineId: lineId ?? "line-" + i,
  }));
  return {
    lines,
    currencyCode: "USD",
    subtotalCents: lines.reduce((sum, l) => sum + l.quantity * l.unitPriceCents, 0),
  };
}
const usd = { currencyCode: "USD" } as const;
const bundle = {
  type: "bundle",
  key: "pair",
  ...usd,
  variantIds: ["a", "b"],
  discountPercent: 25,
  message: "Pair",
} as const;
const buy = {
  type: "bxgy",
  key: "buy",
  ...usd,
  buyQuantity: 2,
  getQuantity: 1,
  discountPercent: 100,
  buyFilter: { productIds: ["a"] },
  getFilter: { productIds: ["b"] },
  message: "Free item",
} as const;
const progress = BlockSchema.parse({
  key: "rewards",
  surface: "cart",
  slot: "progress",
  blockType: "smart_cart_progress_bar",
  currencyCode: "USD",
  tiers: [
    { thresholdCents: 100, label: "Save", rewardType: "percent_discount", discountPercent: 12.5 },
    { thresholdCents: 200, label: "Gift", rewardType: "free_gift", giftVariantId: "gift" },
    { thresholdCents: 300, label: "Fixed", rewardType: "fixed_discount", discountCents: 55 },
  ],
});
function commerce(rules: readonly DiscountRule[], input: CartContext) {
  return runCommerceFunction(commerceInput(compile(rules, "commerce_wasm"), input));
}
function shopify(rules: readonly DiscountRule[], input: CartContext) {
  return runShopifyFunction(compile(rules, "shopify_function"), input);
}
function minorUnits(amount: string, digits: number) {
  const [whole, fraction = ""] = amount.split(".");
  expect(fraction).toHaveLength(digits);
  return Number(whole) * 10 ** digits + Number(fraction || 0);
}
function products(output: ShopifyFunctionOutput) {
  const operation = output.operations.find((op) => "productDiscountsAdd" in op);
  if (!operation) throw new Error("Expected product discounts");
  return operation.productDiscountsAdd;
}
function shopifyTotal(output: ShopifyFunctionOutput, digits = 2) {
  return output.operations
    .flatMap((op) => ("productDiscountsAdd" in op ? op.productDiscountsAdd.candidates : []))
    .reduce((sum, c) => sum + minorUnits(c.value.fixedAmount.amount, digits), 0);
}
function perLine(rules: readonly DiscountRule[], input: CartContext) {
  return Object.fromEntries(
    commerce(rules, input).allocations.map((a) => [a.lineId, a.discountCents]),
  );
}

describe("manifest", () => {
  it("normalizes field and tier order, binds the target and checks serialized data", () => {
    const m = compile([bundle], "commerce_wasm");
    expect(m.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(
      compile(
        [
          {
            message: "Pair",
            key: "pair",
            currencyCode: "USD",
            type: "bundle",
            discountPercent: 25,
            variantIds: ["a", "b"],
          },
        ],
        "commerce_wasm",
      ),
    ).toEqual(m);
    expect(parseFunctionManifest(JSON.parse(JSON.stringify(m)))).toEqual(m);
    expect(compile([bundle], "shopify_function").digest).not.toEqual(m.digest);
    expect(() => parseFunctionManifest({ ...m, rules: [buy] })).toThrow();
    expect(() => runShopifyFunction(m, cart())).toThrow();
    const rules = profileDiscountRules([progress]);
    const tiered = rules.find((r) => r.type === "tiered_spend");
    if (tiered?.type !== "tiered_spend") throw new Error("Expected tiers");
    const reversed = { ...tiered, tiers: tiered.tiers.toReversed() };
    expect(compile([reversed], "commerce_wasm")).toEqual(compile([tiered], "commerce_wasm"));
  });
  it("rejects ambiguous, invalid, padded or duplicate rules", () => {
    for (const rule of [
      { ...bundle, variantIds: ["a", "a"] },
      { ...bundle, discountPercent: 101 },
      { ...bundle, discountPercent: 1e-7 },
      { ...buy, buyQuantity: 0 },
      { ...buy, extra: true },
      { ...buy, key: " buy" },
      { ...buy, message: "Free item " },
      { ...bundle, variantIds: ["a", " b"] },
      { ...bundle, currencyCode: "usd" },
      { type: "bundle", key: "fixed", ...usd, message: "x", quantity: 0, fixedPriceCents: 1 },
      { type: "bundle", key: "fixed", ...usd, message: "x", quantity: 2, fixedPriceCents: -1 },
      {
        type: "free_gwp",
        key: "g",
        ...usd,
        message: "g",
        thresholdCents: 0,
        giftVariantId: "g",
        quantity: 0,
      },
    ]) {
      expect(() => compile([rule as DiscountRule], "commerce_wasm")).toThrow();
    }
    expect(() => compile([buy, buy], "commerce_wasm")).toThrow();
  });
  it("rejects inconsistent totals, ambiguous line targets and invalid currencies", () => {
    const sample = cart(["a", 1, 100], ["b", 1, 100]);
    expect(() => commerce([bundle], { ...sample, subtotalCents: 1 })).toThrow();
    expect(() =>
      commerce([bundle], { ...sample, lines: sample.lines.map((l) => ({ ...l, lineId: "same" })) }),
    ).toThrow();
    for (const currencyCode of ["usd", "US", "XYZ", "USDX", ""])
      expect(() => commerce([bundle], { ...sample, currencyCode })).toThrow();
  });
});

describe("currency minor units (H2)", () => {
  it("formats by ISO-4217 fraction digits and fails closed", () => {
    expect(formatMinorUnits(1050, "USD")).toBe("10.50");
    expect(formatMinorUnits(1, "USD")).toBe("0.01");
    expect(formatMinorUnits(Number.MAX_SAFE_INTEGER, "USD")).toBe("90071992547409.91");
    expect(formatMinorUnits(1000, "JPY")).toBe("1000");
    expect(formatMinorUnits(1000, "KRW")).toBe("1000");
    for (const code of ["KWD", "BHD", "OMR"]) expect(formatMinorUnits(1000, code)).toBe("1.000");
    expect(formatMinorUnits(5, "KWD")).toBe("0.005");
    for (const code of ["usd", "XYZ", "US", "EURO"])
      expect(() => formatMinorUnits(1, code)).toThrow();
    expect(() => formatMinorUnits(1.1, "USD")).toThrow();
    expect(() => formatMinorUnits(-1, "USD")).toThrow();
  });
  it("emits JPY and KWD Shopify amounts in the cart's minor units", () => {
    const yen = { ...cart(["a", 1, 1000], ["b", 1, 1000]), currencyCode: "JPY" };
    const rule = { ...bundle, currencyCode: "JPY", discountPercent: 50 };
    const out = shopify([rule], yen);
    expect(products(out).candidates.map((c) => c.value)).toEqual([
      { fixedAmount: { amount: "500", appliesToEachItem: false } },
      { fixedAmount: { amount: "500", appliesToEachItem: false } },
    ]);
    const dinar = { ...cart(["a", 1, 1000], ["b", 1, 1000]), currencyCode: "KWD" };
    const kwd = shopify([{ ...rule, currencyCode: "KWD" }], dinar);
    expect(shopifyTotal(kwd, 3)).toBe(1000);
    expect(products(kwd).candidates[0]?.value.fixedAmount.amount).toBe("0.500");
  });
});

describe("kernel parity (C2)", () => {
  it("breaks equal remainders by ascending lineId regardless of cart order", () => {
    const forward = cart(["a", 1, 101, "line-a"], ["b", 1, 101, "line-b"]);
    const reverse = cart(["b", 1, 101, "line-b"], ["a", 1, 101, "line-a"]);
    const expected = { "line-a": 26, "line-b": 25 };
    expect(perLine([bundle], forward)).toEqual(expected);
    expect(perLine([bundle], reverse)).toEqual(expected);
    expect(shopify([bundle], reverse)).toEqual(shopify([bundle], forward));
  });
  it("discounts the cheapest BXGY units first, not cart order", () => {
    const same = {
      type: "bxgy",
      key: "b2g1",
      ...usd,
      message: "B2G1",
      buyQuantity: 2,
      getQuantity: 1,
      discountPercent: 100,
    } as const;
    const out = commerce([same], cart(["a", 1, 5000], ["a", 2, 1000]));
    expect(out.totalDiscountCents).toBe(1000);
    expect(out.allocations).toEqual([
      { lineId: "line-1", discountCents: 1000, messages: ["B2G1"] },
    ]);
  });
  it("reserves buy units and caps uses exactly like convert-kernel", () => {
    const input: CartContext = {
      currencyCode: "USD",
      subtotalCents: 125,
      lines: [
        {
          lineId: "both",
          variantId: "both",
          productId: "both",
          tags: ["book"],
          collectionIds: ["sale"],
          unitPriceCents: 10,
          quantity: 2,
        },
        {
          lineId: "get",
          variantId: "get",
          productId: "get",
          collectionIds: ["sale"],
          unitPriceCents: 50,
          quantity: 2,
        },
        { lineId: "other", variantId: "other", productId: "other", unitPriceCents: 1, quantity: 5 },
      ],
    };
    const rule = {
      type: "bxgy",
      key: "book",
      ...usd,
      message: "Book",
      buyQuantity: 1,
      getQuantity: 1,
      discountPercent: 100,
      buyFilter: { requiredTag: "book" },
      getFilter: { requiredCollectionId: "sale" },
    } as const;
    expect(perLine([rule], input)).toEqual({ get: 100 });
    expect(perLine([{ ...rule, maxUsesPerOrder: 1 }], input)).toEqual({ both: 10 });
  });
  it("prices fixed N-item bundles, rewards only profitable groups and merges per line", () => {
    const fixed = {
      type: "bundle",
      key: "two",
      ...usd,
      message: "Two for $40",
      quantity: 2,
      fixedPriceCents: 4000,
    } as const;
    const lines: Item[] = [
      ["a", 1, 5000, "a"],
      ["b", 2, 3000, "b"],
      ["c", 1, 1100, "c"],
      ["d", 2, 1000, "d"],
    ];
    expect(perLine([fixed], cart(...lines))).toEqual({ a: 2500, b: 1573, c: 27 });
    expect(perLine([fixed], cart(["a", 2, 1000, "a"], ["b", 1, 5000, "b"]))).toEqual({
      a: 333,
      b: 1667,
    });
    expect(commerce([fixed], cart(["a", 2, 2000])).allocations).toEqual([]);
    const small = { ...fixed, fixedPriceCents: 500 };
    expect(perLine([small], cart(["c", 4, 301, "c"], ["d", 1, 400, "d"]))).toEqual({
      c: 188,
      d: 115,
    });
  });
  it("auto-adds only missing gift units with custom attributes", () => {
    const gift = {
      type: "free_gwp",
      key: "gift",
      ...usd,
      message: "Gift",
      thresholdCents: 300,
      giftVariantId: "gift",
      quantity: 2,
      customAttributes: [{ key: "gift", value: "yes" }],
    } as const;
    expect(commerce([gift], cart(["a", 1, 299], ["gift", 1, 200]))).toMatchObject({
      totalDiscountCents: 0,
      autoAddGifts: [],
    });
    expect(commerce([gift], cart(["a", 2, 299])).autoAddGifts).toEqual([
      { variantId: "gift", quantity: 2, customAttributes: [{ key: "gift", value: "yes" }] },
    ]);
    const partial = commerce([gift], cart(["a", 2, 299], ["gift", 1, 200]));
    expect(partial.autoAddGifts).toMatchObject([{ quantity: 1 }]);
    expect(partial.allocations).toEqual([
      { lineId: "line-1", discountCents: 200, messages: ["Gift"] },
    ]);
    const cheapest = commerce([gift], cart(["a", 2, 299], ["gift", 2, 300], ["gift", 1, 100]));
    expect(cheapest.allocations.map((a) => [a.lineId, a.discountCents])).toEqual([
      ["line-1", 300],
      ["line-2", 100],
    ]);
  });
  it("round-trips the kernel contract and matches its reference vectors", () => {
    const input = cart(["c", 1, 4001, "c"], ["b", 1, 4000, "b"], ["a", 1, 4000, "a"]);
    const tiered = {
      type: "tiered_spend",
      key: "spend",
      ...usd,
      tiers: [
        { thresholdCents: 12000, rewardType: "fixed_discount", discountCents: 2, label: "Two" },
        { thresholdCents: 7500, rewardType: "percent_discount", discountPercent: 10, label: "Ten" },
      ],
    } as const;
    const manifest = compile([tiered], "commerce_wasm");
    const kernelInput = toKernelDiscountInput(manifest.rules[0]!, input);
    expect(kernelInput.discount).toEqual({
      type: "tiered_spend",
      currencyCode: "USD",
      tiers: [
        { thresholdCents: 7500, percentOff: 10 },
        { thresholdCents: 12000, fixedCentsOff: 2 },
      ],
    });
    const kernelOutput = evaluateKernelDiscount(kernelInput);
    expect(kernelOutput).toEqual({
      freeShippingUnlocked: false,
      totalDiscountCents: 2,
      allocations: [
        { lineId: "a", discountCents: 1 },
        { lineId: "c", discountCents: 1 },
      ],
      autoAddGifts: [],
    });
    const normalized = fromKernelDiscountOutput(JSON.parse(JSON.stringify(kernelOutput)));
    expect(formatCommerceFunctionOutput(normalized)).toEqual({
      freeShippingUnlocked: false,
      totalDiscountCents: 2,
      allocations: [
        { lineId: "a", discountCents: 1, messages: [] },
        { lineId: "c", discountCents: 1, messages: [] },
      ],
      autoAddGifts: [],
    });
    expect(shopifyTotal(formatShopifyFunctionOutput(normalized, "USD"))).toBe(2);
    expect(() => fromKernelDiscountOutput({ ...kernelOutput, totalDiscountCents: 3 })).toThrow();
    expect(() =>
      fromKernelDiscountOutput({
        ...kernelOutput,
        allocations: [{ lineId: "a", discountCents: -1 }],
      }),
    ).toThrow();
    const requests: KernelDiscountInput[] = [];
    const wasm = (request: KernelDiscountInput) => {
      requests.push(request);
      return evaluateKernelDiscount(JSON.parse(JSON.stringify(request)));
    };
    expect(evaluateDiscounts(manifest, input, wasm)).toEqual(evaluateDiscounts(manifest, input));
    expect(requests).toEqual([kernelInput]);
    const bxgy = {
      cart: {
        currencyCode: "USD",
        lines: [
          { lineId: "a", variantId: "a", unitPriceCents: 401, quantity: 5, tags: ["book"] },
          { lineId: "b", variantId: "b", unitPriceCents: 300, quantity: 1, tags: ["book"] },
          { lineId: "c", variantId: "c", unitPriceCents: 100, quantity: 3 },
        ],
      },
      discount: {
        type: "bxgy",
        currencyCode: "USD",
        requiredTag: "book",
        buyQuantity: 2,
        getQuantity: 1,
        percentOff: 50,
      },
    } as const;
    expect(evaluateKernelDiscount(bxgy)).toEqual({
      freeShippingUnlocked: false,
      totalDiscountCents: 351,
      allocations: [
        { lineId: "a", discountCents: 201 },
        { lineId: "b", discountCents: 150 },
      ],
      autoAddGifts: [],
    });
    expect(
      evaluateKernelDiscount({ ...bxgy, discount: { ...bxgy.discount, currencyCode: "EUR" } }),
    ).toMatchObject({ reason: "currency_mismatch", allocations: [] });
    expect(() =>
      evaluateKernelDiscount({
        ...bxgy,
        discount: { ...bxgy.discount, maxUsesPerOrder: -1 },
      }),
    ).toThrow("invalid_bxgy");
  });
  it("reconciles every cent and caps each line like the kernel sweep", () => {
    for (let a = 0; a < 13; a++)
      for (let b = 0; b < 13; b++)
        for (const percent of [1, 15, 50, 75, 99, 100]) {
          const rule = {
            type: "tiered_spend",
            key: "t",
            ...usd,
            tiers: [
              {
                thresholdCents: 0,
                rewardType: "percent_discount",
                discountPercent: percent,
                label: "T",
              },
            ],
          } as const;
          const input = cart(["a", 1, a, "a"], ["b", 2, b, "b"]);
          const out = commerce([rule], input);
          const sum = out.allocations.reduce((s, x) => s + x.discountCents, 0);
          expect(out.totalDiscountCents).toBe(sum);
          expect(sum).toBe(Math.floor(((a + 2 * b) * percent + 50) / 100));
          for (const x of out.allocations)
            expect(x.discountCents).toBeLessThanOrEqual(x.lineId === "a" ? a : 2 * b);
          expect(shopifyTotal(shopify([rule], input))).toBe(sum);
        }
  });
});

describe("Shopify 2026-10 output (C1, M5)", () => {
  const cases: [string, DiscountRule[], CartContext][] = [
    ["2-item bundle", [bundle], cart(["a", 1, 101], ["b", 1, 101])],
    [
      "3-item bundle",
      [{ ...bundle, variantIds: ["a", "b", "c"] }],
      cart(["a", 1, 333], ["b", 1, 333], ["c", 1, 334]),
    ],
    [
      "4-line tiered spend",
      profileDiscountRules([progress]).filter((r) => r.type === "tiered_spend"),
      cart(["a", 1, 101], ["b", 1, 102], ["c", 1, 103], ["d", 1, 104]),
    ],
    [
      "gift + tiered progress bar",
      profileDiscountRules([progress]),
      cart(["a", 1, 150], ["b", 1, 175], ["gift", 1, 200]),
    ],
    ["BXGY multi-line", [buy], cart(["a", 2, 100], ["a", 2, 100], ["b", 1, 625], ["b", 1, 600])],
  ];
  it.each(cases)("applies 100%% of %s cents on every line", (_, rules, input) => {
    const commerceOut = commerce(rules, input);
    const out = shopify(rules, input);
    expect(commerceOut.totalDiscountCents).toBeGreaterThan(0);
    expect(commerceOut.allocations.length).toBeGreaterThan(1);
    expect(out.operations).toHaveLength(1);
    const { selectionStrategy, candidates } = products(out);
    expect(selectionStrategy).toBe("ALL");
    expect(shopifyTotal(out)).toBe(commerceOut.totalDiscountCents);
    expect(
      candidates.map((c) => [c.targets[0]!.cartLine.id, minorUnits(c.value.fixedAmount.amount, 2)]),
    ).toEqual(commerceOut.allocations.map((a) => [a.lineId, a.discountCents]));
    for (const c of candidates) {
      expect(c.targets).toHaveLength(1);
      expect(c.value.fixedAmount.appliesToEachItem).toBe(false);
    }
  });
  it("returns no operations when nothing applies", () => {
    expect(shopify([bundle], cart(["a", 2, 101]))).toEqual({ operations: [] });
  });
  it("caps stacked awards at each line subtotal on both targets", () => {
    const input = cart(["a", 2, 100], ["b", 1, 100]);
    const out = commerce([buy, bundle], input);
    expect(out.allocations).toEqual([
      { lineId: "line-0", discountCents: 25, messages: ["Pair"] },
      { lineId: "line-1", discountCents: 100, messages: ["Free item"] },
    ]);
    expect(out.totalDiscountCents).toBe(125);
    expect(shopifyTotal(shopify([buy, bundle], input))).toBe(125);
    expect(products(shopify([buy, bundle], input)).candidates[1]).toMatchObject({
      message: "Free item",
      targets: [{ cartLine: { id: "line-1" } }],
    });
  });
});

describe("free gifts never self-fund (H1)", () => {
  const rules = profileDiscountRules([progress]);
  it("translates enabled profile tiers and keeps missing gifts", () => {
    expect(profileDiscountRules([{ ...progress, enabled: false }])).toEqual([]);
    expect(commerce(rules, cart(["a", 1, 99])).allocations).toEqual([]);
    expect(commerce(rules, cart(["a", 1, 200]))).toMatchObject({
      allocations: [{ discountCents: 25, messages: ["Save"] }],
      autoAddGifts: [{ variantId: "gift", quantity: 1, customAttributes: [] }],
    });
    expect(commerce(rules, cart(["a", 1, 300])).allocations).toMatchObject([{ discountCents: 55 }]);
    expect(commerce(rules, { ...cart(["a", 1, 300]), currencyCode: "EUR" })).toEqual({
      totalDiscountCents: 0,
      allocations: [],
      autoAddGifts: [],
    });
    expect(commerce(rules, cart(["a", 1, 199], ["gift", 1, 200])).autoAddGifts).toEqual([]);
  });
  it("uses only paid units to choose a tier", () => {
    expect(commerce(rules, cart(["a", 1, 200, "a"], ["gift", 1, 200, "gift"]))).toEqual({
      totalDiscountCents: 225,
      allocations: [
        { lineId: "a", discountCents: 25, messages: ["Save"] },
        { lineId: "gift", discountCents: 200, messages: ["Gift"] },
      ],
      autoAddGifts: [],
    });
  });
  it("puts the full fixed tier on paid items, not on the free gift", () => {
    const input = cart(["a", 1, 300, "a"], ["gift", 1, 200, "gift"]);
    expect(perLine(rules, input)).toEqual({ a: 55, gift: 200 });
    expect(shopifyTotal(shopify(rules, input))).toBe(255);
  });
  it("still counts extra paid units of the gift variant", () => {
    const input = cart(["a", 1, 200, "a"], ["gift", 2, 200, "gift"]);
    expect(commerce(rules, input).allocations).toEqual([
      { lineId: "a", discountCents: 28, messages: ["Fixed"] },
      { lineId: "gift", discountCents: 227, messages: ["Gift", "Fixed"] },
    ]);
    expect(products(shopify(rules, input)).candidates[1]).toMatchObject({
      message: "Gift, Fixed",
    });
  });
});

function excludedCart(amount: number) {
  const c = cart(["a", 1, amount], ["wrap", 1, 100], ["b", 1, 100], ["c", 1, 100]);
  return {
    ...c,
    lines: c.lines.map((l, i) => ({ ...l, tags: i === 2 ? ["card"] : i === 3 ? ["cover"] : [] })),
  };
}
describe("shipping and subtotal classes against the packaged Rust kernel", () => {
  const exclusions = {
    excludedVariantIds: ["wrap"],
    excludedTags: ["card"],
    excludedTag: "cover",
  } as const;
  const shipping = {
    ...usd,
    ...exclusions,
    type: "free_shipping",
    key: "ship",
    thresholdCents: 100,
    message: "Ship free",
  } as const;
  const tier = {
    ...usd,
    type: "tiered_spend",
    key: "order",
    discountClass: "order",
    tiers: [
      { thresholdCents: 100, rewardType: "percent_discount", discountPercent: 10, label: "Ten" },
      { thresholdCents: 200, rewardType: "fixed_discount", discountCents: 50, label: "Fifty" },
    ],
  } as const;
  it("uses eligible spend for delivery and tier labels at the exact boundary", () => {
    const m = compile([shipping, { ...tier, ...exclusions }], "shopify_function");
    for (const value of [99, 100, 200]) {
      const c = excludedCart(value);
      for (const rule of m.rules) {
        const request = toKernelDiscountInput(rule, c);
        expect(wasmDiscount(request)).toEqual(evaluateKernelDiscount(request));
      }
      const delivery = runShopifyDeliveryFunction(m, c, ["D1", "D2"], wasmDiscount);
      expect(delivery).toEqual({
        operations:
          value < 100
            ? []
            : [
                {
                  deliveryDiscountsAdd: {
                    selectionStrategy: "ALL",
                    candidates: [
                      {
                        message: "Ship free",
                        targets: [{ deliveryGroup: { id: "D1" } }, { deliveryGroup: { id: "D2" } }],
                        value: { percentage: { value: "100.0" } },
                      },
                    ],
                  },
                },
              ],
      });
      const output = runShopifyFunction(m, c, wasmDiscount);
      expect(output).toEqual(runShopifyFunction(m, c, evaluateKernelDiscount));
      if (value < 100) expect(output.operations).toEqual([]);
      else
        expect(products(output).candidates).toEqual([
          {
            message: value === 100 ? "Ten" : "Fifty",
            targets: [{ cartLine: { id: "line-0" } }],
            value: {
              fixedAmount: { amount: value === 100 ? "0.10" : "0.50", appliesToEachItem: false },
            },
          },
        ]);
    }
  });
  it("keeps clean order amounts separate and never retries a failed evaluator", () => {
    const m = compile([tier, shipping], "shopify_function");
    const c = excludedCart(100);
    expect(runShopifyFunction(m, c, wasmDiscount)).toEqual({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "Fifty",
                targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                value: { fixedAmount: { amount: "0.50" } },
              },
            ],
          },
        },
      ],
    });
    expect(runShopifyDeliveryFunction(m, c, [])).toEqual({ operations: [] });
    expect(() =>
      runShopifyDeliveryFunction(m, c, ["D"], () => {
        throw new Error("trap");
      }),
    ).toThrow("trap");
    expect(planShopifyDiscountSync([m], []).create.map((x) => x.key)).toEqual(["order", "ship"]);
  });
});

it("compiles free shipping from enabled progress bars for both targets", () => {
  const block = BlockSchema.parse({
    ...progress,
    tiers: [{ thresholdCents: 100, label: "Delivery", rewardType: "free_shipping" }],
  });
  const rules = profileDiscountRules([block]);
  expect(commerce(rules, cart(["a", 1, 99])).freeShippingUnlocked).toBe(false);
  expect(commerce(rules, cart(["a", 1, 100])).freeShippingUnlocked).toBe(true);
  expect(
    runShopifyDeliveryFunction(compile(rules, "shopify_function"), cart(["a", 1, 100]), ["g"])
      .operations[0]?.deliveryDiscountsAdd.candidates[0]?.message,
  ).toBe("Delivery");
});

it("agrees with live WASM on group and gift exclusions", () => {
  const c = excludedCart(100);
  for (const offer of [
    { ...buy, buyQuantity: 1 },
    { type: "free_gwp", thresholdCents: 100, giftVariantId: "wrap" },
    { type: "bundle", quantity: 2, fixedPriceCents: 10 },
  ] as const) {
    const rule = compile(
      [
        {
          key: "promo",
          message: "Promo",
          ...usd,
          ...offer,
          excludedVariantIds: ["wrap"],
          excludedTags: ["card", "cover"],
        },
      ],
      "shopify_function",
    ).rules[0]!;
    const request = toKernelDiscountInput(rule, c);
    expect(wasmDiscount(request)).toEqual(evaluateKernelDiscount(request));
    expect(wasmDiscount(request).allocations).toEqual([]);
  }
});

describe("progress bar exclusions reach every emitted rule (C-4)", () => {
  const block = BlockSchema.parse({
    ...progress,
    excludedVariantIds: ["gift-card"],
    excludedTags: ["card"],
    tiers: [
      { thresholdCents: 100, label: "Delivery", rewardType: "free_shipping" },
      { thresholdCents: 150, label: "Save", rewardType: "percent_discount", discountPercent: 50 },
      { thresholdCents: 200, label: "Gift", rewardType: "free_gift", giftVariantId: "gift" },
      { thresholdCents: 250, label: "Fixed", rewardType: "fixed_discount", discountCents: 40 },
    ],
  });
  const rules = profileDiscountRules([block]);
  // A $500 gift card and a $500 tagged card would each cross every tier; only the $0.50 line is eligible.
  function excludedOnly(paidCents: number): CartContext {
    const c = cart(["gift-card", 1, 500, "gc"], ["tagged", 1, 500, "tagged"], ["a", 1, paidCents]);
    return {
      ...c,
      lines: c.lines.map((l) => ({ ...l, tags: l.lineId === "tagged" ? ["card"] : [] })),
    };
  }

  it("refuses at profile validation every exclusion the function manifest would refuse at sync", () => {
    for (const bad of [" card", "card ", "\t", "\ud800"]) {
      for (const field of ["excludedVariantIds", "excludedTags"] as const) {
        const parsed = BlockSchema.safeParse({ ...block, [field]: [bad] });
        expect(parsed.success, `${field} ${JSON.stringify(bad)}`).toBe(false);
      }
    }
    // What the profile accepts, the manifest compiles.
    const unicode = BlockSchema.parse({
      ...block,
      excludedTags: ["ÉTÉ 😀"],
      excludedVariantIds: ["a b"],
    });
    for (const target of ["commerce_wasm", "shopify_function"] as const) {
      expect(() => compile(profileDiscountRules([unicode]), target), target).not.toThrow();
    }
  });

  it("forwards excludedVariantIds and excludedTags onto free_shipping, free_gwp and tiered_spend", () => {
    expect(rules.map((r) => r.type).toSorted()).toEqual(
      ["free_gwp", "free_shipping", "tiered_spend"].toSorted(),
    );
    for (const rule of rules) {
      expect(rule, rule.type).toMatchObject({
        excludedVariantIds: ["gift-card"],
        excludedTags: ["card"],
      });
    }
    for (const target of ["commerce_wasm", "shopify_function"] as const) {
      for (const rule of compile(rules, target).rules) {
        expect(rule, `${target} ${rule.type}`).toMatchObject({
          excludedVariantIds: ["gift-card"],
          excludedTags: ["card"],
        });
      }
    }
  });

  it("never lets excluded lines unlock or receive a discount, gift or free shipping", () => {
    const c = excludedOnly(50);
    expect(commerce(rules, c)).toMatchObject({
      totalDiscountCents: 0,
      allocations: [],
      autoAddGifts: [],
      freeShippingUnlocked: false,
    });
    expect(shopifyTotal(shopify(rules, c))).toBe(0);
    const manifest = compile(rules, "shopify_function");
    expect(runShopifyDeliveryFunction(manifest, c, ["g"])).toEqual({ operations: [] });
    for (const rule of manifest.rules) {
      const request = toKernelDiscountInput(rule, c);
      expect(wasmDiscount(request), rule.type).toEqual(evaluateKernelDiscount(request));
      expect(wasmDiscount(request).allocations, rule.type).toEqual([]);
    }
  });

  it("rewards only the eligible line once it alone crosses a tier", () => {
    const out = commerce(rules, excludedOnly(160));
    expect(out.allocations).toEqual([{ lineId: "line-2", discountCents: 80, messages: ["Save"] }]);
    expect(out.freeShippingUnlocked).toBe(true);
    expect(out.autoAddGifts).toEqual([]);
  });
});
