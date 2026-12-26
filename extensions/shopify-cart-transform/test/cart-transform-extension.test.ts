import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compileCartTransformManifest as compile,
  formatMinorUnits,
  hasMonetaryAmountRules,
  parseExactDecimalToMinorUnits,
  type CartTransformRule,
} from "@archwayai/convert-functions-bridge";
import { runCartTransform } from "../src/reference.ts";

function line(id: string, amount: string, skip = false) {
  const money = { amount, currencyCode: "USD" };
  return {
    id,
    quantity: 1,
    cost: { amountPerQuantity: money, totalAmount: money },
    merchandise: {
      __typename: "ProductVariant",
      id,
      product: { id: "p", hasTags: [{ tag: "skip", hasTag: skip }] },
    },
  };
}
const input = (jsonValue: unknown, lines: ReturnType<typeof line>[]) => ({
  cart: { lines },
  cartTransform: { metafield: { jsonValue } },
});
const price = (amount: string) => ({ adjustment: { fixedPricePerUnit: { amount } } });
const protection = compile([
  {
    type: "line_update",
    variantId: "protection",
    excludedTags: ["skip"],
    excludedVariantIds: ["gift"],
    pricing: { percentOfEligibleSubtotalBps: 250 },
  },
]);

it("merges only a complete set and forwards keyed attributes", () => {
  const manifest = compile([
    {
      type: "lines_merge",
      parentVariantId: "parent",
      title: "Pair",
      discountPercent: 10,
      components: [
        { variantId: "a", quantity: 1 },
        { variantId: "b", quantity: 1 },
      ],
    },
  ]);
  const a = { ...line("a", "10.00"), attributes: { key: "bundle", value: "one" } };
  expect(runCartTransform(input(manifest, [a]))).toEqual({ operations: [] });
  expect(runCartTransform(input(manifest, [line("b", "5.00"), a]))).toEqual({
    operations: [
      {
        linesMerge: {
          parentVariantId: "parent",
          title: "Pair",
          price: { percentageDecrease: { value: "10" } },
          cartLines: [
            { cartLineId: "a", quantity: 1 },
            { cartLineId: "b", quantity: 1 },
          ],
          attributes: [a.attributes],
        },
      },
    ],
  });
});
it("expands a parent without losing the last cent", () => {
  const manifest = compile([
    {
      type: "line_expand",
      parentVariantId: "parent",
      components: [
        { merchandiseId: "a", quantity: 1, weightBps: 5000 },
        { merchandiseId: "b", quantity: 1, weightBps: 5000 },
      ],
    },
  ]);
  expect(runCartTransform(input(manifest, [line("parent", "15.010")]))).toEqual({
    operations: [
      {
        lineExpand: {
          cartLineId: "parent",
          expandedCartItems: [
            { merchandiseId: "a", quantity: 1, price: price("7.51") },
            { merchandiseId: "b", quantity: 1, price: price("7.50") },
          ],
        },
      },
    ],
  });
});
it("excludes the target, excluded variants and tagged lines from protection pricing", () => {
  const lines = [
    line("protection", "8.00"),
    line("gift", "5.99"),
    line("other", "50", true),
    line("item", "100.20"),
  ];
  expect(runCartTransform(input(protection, lines))).toEqual({
    operations: [{ lineUpdate: { cartLineId: "protection", price: price("2.51") } }],
  });
});
it("fails closed on invalid manifests, missing tags or invalid money", () => {
  const target = line("protection", "1");
  const incomplete = line("item", "5");
  incomplete.merchandise.product.hasTags = [];
  for (const raw of [
    null,
    {},
    input({ rules: [] }, [target]),
    input({ ...protection, tags: [] }, [target]),
    input(protection, [target, incomplete]),
    input(protection, [target, line("bad", "1.001")]),
  ])
    expect(runCartTransform(raw)).toEqual({ operations: [] });
});

it("excludes sellingPlanAllocation lines from transform targeting and ignores CustomProduct lines", () => {
  const manifest = compile([
    {
      type: "lines_merge",
      parentVariantId: "parent",
      title: "Pair",
      discountPercent: 10,
      components: [{ variantId: "sub", quantity: 1 }],
    },
    {
      type: "line_update",
      variantId: "protection",
      pricing: { percentOfEligibleSubtotalBps: 500 },
    },
  ]);
  const subLine = {
    ...line("sub", "20.00"),
    sellingPlanAllocation: { sellingPlan: { id: "gid://shopify/SellingPlan/1" } },
  };
  const customLine = {
    id: "custom-1",
    quantity: 1,
    cost: {
      amountPerQuantity: { amount: "10.00", currencyCode: "USD" },
      totalAmount: { amount: "10.00", currencyCode: "USD" },
    },
    merchandise: { __typename: "CustomProduct" },
  };
  const result = runCartTransform({
    cart: { lines: [subLine, customLine, line("protection", "5.00")] },
    cartTransform: { metafield: { jsonValue: manifest } },
  });
  // subLine must not be merged because it has a selling plan, while protection still updates
  // to 5% of $20.00 = $1.00 (CustomProduct ignored without killing protection).
  expect(result).toEqual({
    operations: [{ lineUpdate: { cartLineId: "protection", price: price("1.00") } }],
  });
});

// ---------------------------------------------------------------------------------------------
// Parity of the native `convert-kernel` WASM `runCartTransform` symbol with the TypeScript above.

// The extension tsconfig has no DOM lib, so declare the one runtime API this test needs.
declare const WebAssembly: {
  instantiate(bytes: Uint8Array, imports: object): Promise<{ instance: { exports: object } }>;
};
interface KernelExports {
  memory: { buffer: ArrayBuffer };
  alloc(length: number): number;
  dealloc(pointer: number, length: number): void;
  runCartTransform(pointer: number, length: number): bigint;
}
const kernel = (
  await WebAssembly.instantiate(
    readFileSync(
      new URL("../../../packages/rules-engine/wasm/convert_kernel.wasm", import.meta.url),
    ),
    {},
  )
).instance.exports as KernelExports;

/** `null` body passes a null pointer with a non-zero length. */
function wasmTransform(body: string | Uint8Array | null): unknown {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const length = bytes?.length ?? 8;
  const pointer = bytes && length > 0 ? kernel.alloc(length) : 0;
  if (bytes && length > 0) new Uint8Array(kernel.memory.buffer, pointer, length).set(bytes);
  const packed = kernel.runCartTransform(pointer, bytes ? length : 8);
  const resultPointer = Number(packed >> 32n);
  const resultLength = Number(packed & 0xffff_ffffn);
  const text = new TextDecoder().decode(
    new Uint8Array(kernel.memory.buffer, resultPointer, resultLength).slice(),
  );
  kernel.dealloc(resultPointer, resultLength);
  if (pointer) kernel.dealloc(pointer, length);
  return JSON.parse(text);
}
const wasmRun = (payload: unknown) => wasmTransform(JSON.stringify(payload));

const CURRENCIES = [
  { code: "USD", unit: 100, price: (n: number) => (n / 100).toFixed(2) },
  { code: "JPY", unit: 1, price: (n: number) => String(n) },
  { code: "KWD", unit: 1000, price: (n: number) => (n / 1000).toFixed(3) },
] as const;
type Currency = (typeof CURRENCIES)[number];

function cartLine(
  currency: Currency,
  id: string,
  quantity: number,
  units: number,
  extra: Record<string, unknown> = {},
  tags: { tag: string; hasTag: boolean }[] = [],
) {
  const cents = units * currency.unit;
  const money = (amount: number) => ({
    amount: currency.price(amount),
    currencyCode: currency.code,
  });
  return {
    id: `line-${id}`,
    quantity,
    cost: { amountPerQuantity: money(cents), totalAmount: money(cents * quantity) },
    merchandise: {
      __typename: "ProductVariant",
      id,
      product: { id: `product-${id}`, hasTags: tags },
    },
    ...extra,
  };
}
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

const tag = (hasTag: boolean) => [{ tag: "skip", hasTag }];
function scenarios(currency: Currency) {
  const { unit } = currency;
  const lines = (...extra: ReturnType<typeof cartLine>[]) => [
    cartLine(currency, "a", 2, 10, {}, tag(false)),
    cartLine(currency, "b", 1, 5, {}, tag(false)),
    cartLine(currency, "protection", 1, 4, {}, tag(false)),
    cartLine(currency, "tagged", 1, 50, {}, tag(true)),
    ...extra,
  ];
  const rules: Record<string, [Parameters<typeof compile>[0], ReturnType<typeof lines>][]> = {
    "merge components with a percentage": [
      [
        [
          {
            type: "lines_merge",
            parentVariantId: "parent",
            title: "Pair",
            discountPercent: 15,
            components: [
              { variantId: "a", quantity: 1 },
              { variantId: "b", quantity: 1 },
            ],
          },
        ],
        lines(),
      ],
    ],
    "merge components at a fixed price, capped": [
      [
        [
          {
            type: "lines_merge",
            parentVariantId: "parent",
            title: "Fixed",
            fixedBundlePriceCents: 9 * unit,
            maxBundlesPerOrder: 1,
            components: [{ variantId: "a", quantity: 2 }],
          },
        ],
        lines(),
      ],
    ],
    "merge mix and match by product ids and tags": [
      [
        [
          {
            type: "lines_merge",
            parentVariantId: "parent",
            title: "Mix",
            mixAndMatch: { productIds: ["product-a", "product-b"], quantity: 2 },
          },
          {
            type: "lines_merge",
            parentVariantId: "parent-2",
            title: "Tagged",
            discountPercent: 5,
            mixAndMatch: { tags: ["skip"], quantity: 1 },
          },
        ],
        lines(),
      ],
    ],
    "expand with weights": [
      [
        [
          {
            type: "line_expand",
            parentVariantId: "a",
            components: [
              { merchandiseId: "x", quantity: 1, weightBps: 3333 },
              { merchandiseId: "y", quantity: 2, weightBps: 6667 },
            ],
          },
        ],
        lines(),
      ],
    ],
    "expand with fixed unit prices": [
      [
        [
          {
            type: "line_expand",
            parentVariantId: "b",
            components: [
              { merchandiseId: "x", quantity: 1, fixedUnitPriceCents: 3 * unit },
              { merchandiseId: "y", quantity: 1, fixedUnitPriceCents: 2 * unit },
            ],
          },
        ],
        lines(),
      ],
    ],
    "update by percent with limits and exclusions": [
      [
        [
          {
            type: "line_update",
            variantId: "protection",
            excludedTags: ["skip"],
            excludedVariantIds: ["b"],
            pricing: { percentOfEligibleSubtotalBps: 333, minCents: unit, maxCents: 5 * unit },
          },
        ],
        lines(),
      ],
    ],
    "update by subtotal tiers": [
      [
        [
          {
            type: "line_update",
            variantId: "protection",
            pricing: {
              tiers: [
                { minSubtotalCents: 0, priceCents: unit },
                { minSubtotalCents: 20 * unit, priceCents: 2 * unit },
              ],
            },
          },
        ],
        lines(),
      ],
    ],
    "forwarded attributes (single, array and null values) and selling plans": [
      [
        [
          {
            type: "lines_merge",
            parentVariantId: "parent",
            title: "Pair",
            components: [
              { variantId: "a", quantity: 1 },
              { variantId: "b", quantity: 1 },
            ],
          },
          {
            type: "line_update",
            variantId: "protection",
            pricing: { percentOfEligibleSubtotalBps: 100 },
          },
        ],
        [
          cartLine(currency, "a", 1, 10, { attributes: { key: "k", value: "one" } }),
          cartLine(currency, "b", 1, 5, {
            attributes: [
              { key: "k", value: "two" },
              { key: "gone", value: null },
            ],
          }),
          cartLine(currency, "protection", 1, 4, { attributes: null }),
          cartLine(currency, "plan", 1, 9, { sellingPlanAllocation: { sellingPlan: { id: "p" } } }),
          {
            id: "custom",
            quantity: 1,
            cost: cartLine(currency, "x", 1, 1).cost,
            merchandise: { __typename: "CustomProduct" },
          },
        ] as never,
      ],
    ],
  };
  return Object.entries(rules);
}
const wrap = (manifest: unknown, lines: unknown[]) => ({
  cart: { lines },
  cartTransform: { metafield: { jsonValue: manifest } },
});

describe("compiled WASM matches the TypeScript Shopify cart transform", () => {
  for (const currency of CURRENCIES) {
    for (const [name, cases] of scenarios(currency)) {
      it(`${currency.code}: ${name}`, () => {
        for (const [rules, lines] of cases) {
          // Minor-unit amounts are bound to one currency, so those manifests must name it.
          const scoped = hasMonetaryAmountRules(rules as CartTransformRule[])
            ? { currencyCode: currency.code }
            : {};
          if ("currencyCode" in scoped) {
            expect(() => compile({ rules: rules as CartTransformRule[] })).toThrow(/currencyCode/);
          }
          for (const extra of [
            scoped,
            { currencyCode: currency.code },
            { ...scoped, attributeKey: "bundle" },
          ]) {
            const manifest = compile({ rules: rules as CartTransformRule[], ...extra });
            const payload = wrap(manifest, lines);
            const expected = runCartTransform(payload);
            // Every positive scenario must operate, so a matching pair of empties cannot pass.
            expect(expected.operations.length, name).toBeGreaterThan(0);
            expect(wasmRun(payload)).toEqual(expected);
            expect(wasmRun(reverseKeys(payload))).toEqual(expected);
            expect(wasmRun(wrap(JSON.stringify(manifest), lines))).toEqual(expected);
          }
        }
      });
    }
  }
  it("fails closed on a tampered digest, tag variables, schema version or extra keys", () => {
    const [usd] = CURRENCIES;
    const manifest = compile([
      {
        type: "line_update",
        variantId: "protection",
        excludedTags: ["skip"],
        pricing: { percentOfEligibleSubtotalBps: 250 },
      },
    ]);
    const lines = [
      cartLine(usd, "protection", 1, 8, {}, [{ tag: "skip", hasTag: false }]),
      cartLine(usd, "item", 1, 40, {}, [{ tag: "skip", hasTag: false }]),
    ];
    expect(wasmRun(wrap(manifest, lines))).toEqual(runCartTransform(wrap(manifest, lines)));
    expect(JSON.stringify(wasmRun(wrap(manifest, lines)))).toContain("lineUpdate");
    for (const bad of [
      { ...manifest, digest: "0".repeat(64) },
      { ...manifest, tags: [] },
      { ...manifest, schemaVersion: 2 },
      { ...manifest, extra: true },
      { ...manifest, rules: [] },
      null,
      {},
      "not json",
    ]) {
      expect(wasmRun(wrap(bad, lines))).toEqual({ operations: [] });
      expect(runCartTransform(wrap(bad, lines))).toEqual({ operations: [] });
    }
  });
  it("fails closed on non-object attributes and invalid optional manifest fields", () => {
    const [usd] = CURRENCIES;
    const rules = [
      {
        type: "line_update",
        variantId: "protection",
        pricing: { percentOfEligibleSubtotalBps: 250 },
      },
    ];
    const signed = (extra: Record<string, unknown>) => {
      const body = { rules, ...extra, schemaVersion: 1, tags: [] };
      return { ...body, digest: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
    };
    const lines = (attributes?: unknown) => [
      cartLine(usd, "protection", 1, 8, attributes === undefined ? {} : { attributes }),
      cartLine(usd, "item", 1, 40),
    ];
    const good = wasmRun(wrap(signed({ currencyCode: "USD", attributeKey: "bundle" }), lines()));
    expect(JSON.stringify(good)).toContain("lineUpdate");
    const withAttributes = lines([
      { key: "k", value: "v" },
      { key: "n", value: null },
    ]);
    expect(wasmRun(wrap(signed({}), withAttributes))).toEqual(good);
    for (const attributes of [123, true, ["x"], [{ value: "v" }], [{ key: "k", value: 1 }]]) {
      expect(wasmRun(wrap(signed({}), lines(attributes)))).toEqual({ operations: [] });
    }
    for (const extra of [{ currencyCode: "usd" }, { attributeKey: " k" }, { attributeKey: "" }]) {
      expect(wasmRun(wrap(signed(extra), lines()))).toEqual({ operations: [] });
    }
  });
  it("fails closed on invalid money, missing tag data and mixed currencies", () => {
    const [usd, jpy] = CURRENCIES;
    const manifest = compile([
      {
        type: "line_update",
        variantId: "protection",
        excludedTags: ["skip"],
        pricing: { percentOfEligibleSubtotalBps: 250 },
      },
    ]);
    const skip = [{ tag: "skip", hasTag: false }];
    // Every case but "missing tag data" carries its tag data, so only one thing is wrong.
    const bad = [
      [
        cartLine(usd, "protection", 1, 8, {}, skip),
        { ...cartLine(usd, "x", 1, 1, {}, skip), cost: cartLine(jpy, "x", 1, 1).cost },
      ],
      [cartLine(usd, "protection", 1, 8)],
      [
        cartLine(usd, "protection", 1, 8, {}, [{ tag: "skip", hasTag: false }]),
        cartLine(usd, "bad", 1, 1, {}, skip),
      ],
    ];
    (bad[2]![1] as ReturnType<typeof cartLine>).cost.amountPerQuantity.amount = "1.001";
    // The control proves the shared shape is valid before each single fault is introduced.
    const control = wrap(manifest, [
      cartLine(usd, "protection", 1, 8, {}, skip),
      cartLine(usd, "x", 1, 1, {}, skip),
    ]);
    expect(runCartTransform(control).operations).not.toEqual([]);
    expect(wasmRun(control)).toEqual(runCartTransform(control));
    for (const lines of bad) {
      const payload = wrap(manifest, lines);
      expect(wasmRun(payload)).toEqual(runCartTransform(payload));
      expect(wasmRun(payload)).toEqual({ operations: [] });
    }
  });
  it("fails closed on malformed JSON, empty payload and a null pointer", () => {
    for (const payload of [
      "{",
      "",
      "null",
      "[]",
      '{"cart":1}',
      new Uint8Array([0xff, 0xfe]),
      null,
    ]) {
      expect(wasmTransform(payload)).toEqual({ operations: [] });
    }
  });
});

describe("compiled WASM enforces the full strict cart transform schema", () => {
  const empty = { operations: [] };
  const [usd] = CURRENCIES;
  const skip = [{ tag: "skip", hasTag: false }];
  const cartLines = () => [
    cartLine(usd, "a", 1, 10, {}, skip),
    cartLine(usd, "b", 1, 5, {}, skip),
    cartLine(usd, "protection", 1, 4, {}, skip),
  ];
  /** Signs the rules exactly as written (their key order is the digest order). */
  const signed = (rules: unknown[], extra: Record<string, unknown> = {}) => {
    const body = { rules, ...extra, schemaVersion: 1, tags: [] };
    return { ...body, digest: createHash("sha256").update(JSON.stringify(body)).digest("hex") };
  };
  const pair = (patch: Record<string, unknown> = {}) => ({
    type: "lines_merge",
    parentVariantId: "parent",
    title: "Pair",
    components: [
      { variantId: "a", quantity: 1 },
      { variantId: "b", quantity: 1 },
    ],
    ...patch,
  });
  const update = (pricing: unknown, patch: Record<string, unknown> = {}) => ({
    type: "line_update",
    variantId: "protection",
    ...patch,
    pricing,
  });
  const wasm = (rule: unknown, extra?: Record<string, unknown>) =>
    wasmRun(wrap(signed([rule], extra), cartLines()));
  const ts = (rule: unknown, extra?: Record<string, unknown>) =>
    runCartTransform(wrap(signed([rule], extra), cartLines()) as never);

  it("accepts the valid control shapes", () => {
    for (const rule of [
      pair(),
      pair({ maxBundlesPerOrder: 2000 }),
      update({ percentOfEligibleSubtotalBps: 250, minCents: 1, maxCents: 900 }),
      update({
        tiers: [
          { minSubtotalCents: 0, priceCents: 100 },
          { minSubtotalCents: 5, priceCents: 200 },
        ],
      }),
    ]) {
      const usdScope = hasMonetaryAmountRules([rule as CartTransformRule])
        ? { currencyCode: "USD" }
        : {};
      expect(ts(rule, usdScope).operations, JSON.stringify(rule)).not.toEqual([]);
      expect(wasm(rule, usdScope), JSON.stringify(rule)).toEqual(ts(rule, usdScope));
    }
  });
  it("rejects what Zod rejects, whatever the digest says", () => {
    const rejected: Record<string, unknown> = {
      "maxBundlesPerOrder 2001": pair({ maxBundlesPerOrder: 2001 }),
      "maxBundlesPerOrder 0": pair({ maxBundlesPerOrder: 0 }),
      "maxBundlesPerOrder null": pair({ maxBundlesPerOrder: null }),
      "padded title": pair({ title: " Pair" }),
      "trailing space title": pair({ title: "Pair " }),
      "empty title": pair({ title: "" }),
      "padded component variant": pair({
        components: [{ variantId: " a", quantity: 1 }],
      }),
      "component quantity 2001": pair({
        components: [{ variantId: "a", quantity: 2001 }],
      }),
      "components and mixAndMatch": pair({ mixAndMatch: { tags: ["skip"], quantity: 1 } }),
      "neither components nor mixAndMatch": pair({ components: undefined }),
      "mixAndMatch without a filter": pair({ components: undefined, mixAndMatch: { quantity: 1 } }),
      "mixAndMatch null": pair({ components: undefined, mixAndMatch: null }),
      "percent and fixed price": pair({ discountPercent: 10, fixedBundlePriceCents: 100 }),
      "percent null": pair({ discountPercent: null }),
      "percent 101": pair({ discountPercent: 101 }),
      "fixed price null": pair({ fixedBundlePriceCents: null }),
      "unknown key": pair({ extra: 1 }),
      "minCents null": update({ percentOfEligibleSubtotalBps: 250, minCents: null }),
      "maxCents null": update({ percentOfEligibleSubtotalBps: 250, maxCents: null }),
      "min above max": update({ percentOfEligibleSubtotalBps: 250, minCents: 9, maxCents: 1 }),
      "bps 10001": update({ percentOfEligibleSubtotalBps: 10001 }),
      "empty tiers": update({ tiers: [] }),
      "tiers not increasing": update({
        tiers: [
          { minSubtotalCents: 5, priceCents: 1 },
          { minSubtotalCents: 5, priceCents: 2 },
        ],
      }),
      "excludedTags null": update({ percentOfEligibleSubtotalBps: 250 }, { excludedTags: null }),
      "padded excluded variant": update(
        { percentOfEligibleSubtotalBps: 250 },
        { excludedVariantIds: [" a"] },
      ),
      "expand weights not summing": {
        type: "line_expand",
        parentVariantId: "a",
        components: [{ merchandiseId: "x", quantity: 1, weightBps: 5000 }],
      },
      "expand fixed price null": {
        type: "line_expand",
        parentVariantId: "a",
        components: [{ merchandiseId: "x", quantity: 1, fixedUnitPriceCents: null }],
      },
    };
    for (const [name, rule] of Object.entries(rejected)) {
      expect(wasm(rule), name).toEqual(empty);
      expect(ts(rule), name).toEqual(empty);
    }
  });
});

describe("compiled WASM matches the TypeScript on equivalent JSON and Unicode", () => {
  const empty = { operations: [] };
  const [usd] = CURRENCIES;
  const skip = [{ tag: "skip", hasTag: false }];
  const manifest = compile([
    {
      type: "line_update",
      variantId: "protection",
      excludedTags: ["skip"],
      pricing: { percentOfEligibleSubtotalBps: 250 },
    },
  ]);
  const lines = (extra: Record<string, unknown> = {}) => [
    cartLine(usd, "protection", 1, 8, extra, skip),
    cartLine(usd, "item", 1, 40, {}, skip),
  ];
  const spelled = (payload: unknown, edits: [string, string][]) => {
    let text = JSON.stringify(payload);
    for (const [from, to] of edits) {
      expect(text).toContain(from);
      text = text.replace(from, to);
    }
    return wasmTransform(text);
  };
  it("accepts integers spelled 250.0, 1.0, -0.0 and 2.5e2", () => {
    const payload = wrap(manifest, lines());
    const expected = runCartTransform(payload);
    expect(expected.operations).not.toEqual([]);
    for (const edit of [
      ['"percentOfEligibleSubtotalBps":250', '"percentOfEligibleSubtotalBps":250.0'],
      ['"percentOfEligibleSubtotalBps":250', '"percentOfEligibleSubtotalBps":2.5e2'],
      ['"schemaVersion":1', '"schemaVersion":1.0'],
      ['"quantity":1', '"quantity":1.0'],
    ] as [string, string][]) {
      expect(spelled(payload, [edit]), edit[1]).toEqual(expected);
    }
    const free = compile({
      rules: [
        {
          type: "line_update",
          variantId: "protection",
          pricing: { tiers: [{ minSubtotalCents: 0, priceCents: 100 }] },
        },
      ],
      currencyCode: "USD",
    });
    const freePayload = wrap(free, lines());
    expect(spelled(freePayload, [['"minSubtotalCents":0', '"minSubtotalCents":-0.0']])).toEqual(
      runCartTransform(freePayload),
    );
    expect(
      spelled(payload, [
        ['"percentOfEligibleSubtotalBps":250', '"percentOfEligibleSubtotalBps":250.5'],
      ]),
    ).toEqual(empty);
  });
  it("fails closed on malformed tag data and attributes", () => {
    for (const hasTags of [{}, [null], "x"]) {
      const bad = lines();
      Object.assign(bad[1]!.merchandise.product, { hasTags });
      expect(wasmRun(wrap(manifest, bad)), JSON.stringify(hasTags)).toEqual(empty);
      expect(runCartTransform(wrap(manifest, bad)), JSON.stringify(hasTags)).toEqual(empty);
    }
    for (const attributes of [{ key: "k" }, [{ key: "k" }], [{ value: "v" }]]) {
      const payload = wrap(manifest, lines({ attributes }));
      expect(wasmRun(payload), JSON.stringify(attributes)).toEqual(empty);
      expect(runCartTransform(payload as never), JSON.stringify(attributes)).toEqual(empty);
    }
  });
  it("accepts supplementary-plane text and rejects lone surrogates", () => {
    const emoji = wrap(manifest, lines({ attributes: [{ key: "k", value: "😀" }] }));
    expect(runCartTransform(emoji).operations).not.toEqual([]);
    expect(wasmRun(emoji)).toEqual(runCartTransform(emoji));
    expect(() =>
      compile([
        { type: "line_update", variantId: "\ud800", pricing: { percentOfEligibleSubtotalBps: 1 } },
      ]),
    ).toThrow();
    const lone = wrap(manifest, lines({ attributes: [{ key: "k", value: "x" }] }));
    expect(runCartTransform(lone).operations).not.toEqual([]);
    const text = JSON.stringify(lone).replace('"value":"x"', '"value":"\\ud800"');
    expect(text).toContain("\\ud800");
    expect(wasmTransform(text)).toEqual(empty);
    expect(runCartTransform(JSON.parse(text))).toEqual(empty);
  });
  it("uses the shared ISO-4217 exponents for every price it writes", () => {
    const source = readFileSync(
      new URL("../../../crates/convert-kernel/src/shopify_abi.rs", import.meta.url),
      "utf8",
    );
    const codes = /const CURRENCIES: &str = "([A-Z]+)";/.exec(source)![1]!.match(/.{3}/g)!;
    expect(codes).toHaveLength(165);
    for (const code of codes) {
      const money = (minor: number) => {
        const amount = formatMinorUnits(minor, code);
        return { amount, currencyCode: code };
      };
      const item = (id: string, minor: number) => ({
        id: `line-${id}`,
        quantity: 1,
        cost: { amountPerQuantity: money(minor), totalAmount: money(minor) },
        merchandise: {
          __typename: "ProductVariant",
          id,
          product: { id: `product-${id}`, hasTags: skip },
        },
      });
      const payload = wrap(manifest, [item("protection", 800), item("item", 4000)]);
      const expected = {
        operations: [
          {
            lineUpdate: {
              cartLineId: "line-protection",
              price: { adjustment: { fixedPricePerUnit: { amount: formatMinorUnits(100, code) } } },
            },
          },
        ],
      };
      expect(runCartTransform(payload as never), code).toEqual(expected);
      expect(wasmRun(payload), code).toEqual(expected);
    }
    // Other codes never reach the kernel.
    for (const bad of ["ZZZ", "XXX", "usd"]) {
      const money = { amount: "10.00", currencyCode: bad };
      const payload = wrap(manifest, [
        {
          ...cartLine(usd, "protection", 1, 8, {}, skip),
          cost: { amountPerQuantity: money, totalAmount: money },
        },
      ]);
      expect(wasmRun(payload), bad).toEqual(empty);
    }
  });
  it("matches canonical parseExactDecimalToMinorUnits and WASM on float traps, ISO exponents and overflow", () => {
    const update100 = compile([
      {
        type: "line_update",
        variantId: "protection",
        excludedTags: ["skip"],
        pricing: { percentOfEligibleSubtotalBps: 10_000 },
      },
    ]);
    const mk = (currencyCode: string, amount: string) =>
      wrap(update100, [
        {
          id: "line-protection",
          quantity: 1,
          cost: {
            amountPerQuantity: { amount: "1", currencyCode },
            totalAmount: { amount: "1", currencyCode },
          },
          merchandise: {
            __typename: "ProductVariant",
            id: "protection",
            product: { id: "product-protection", hasTags: skip },
          },
        },
        {
          id: "line-item",
          quantity: 1,
          cost: {
            amountPerQuantity: { amount, currencyCode },
            totalAmount: { amount, currencyCode },
          },
          merchandise: {
            __typename: "ProductVariant",
            id: "item",
            product: { id: "product-item", hasTags: skip },
          },
        },
      ]);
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
      const payload = mk(code, amount);
      const expected = {
        operations: [
          {
            lineUpdate: {
              cartLineId: "line-protection",
              price: {
                adjustment: {
                  fixedPricePerUnit: { amount: formatMinorUnits(expectedMinor, code) },
                },
              },
            },
          },
        ],
      };
      expect(runCartTransform(payload as never), `${code} ${amount}`).toEqual(expected);
      expect(wasmRun(payload), `${code} ${amount}`).toEqual(expected);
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
      const payload = mk(code, bad);
      expect(runCartTransform(payload as never), `${code} ${bad}`).toEqual(empty);
      expect(wasmRun(payload), `${code} ${bad}`).toEqual(empty);
    }
  });
});
