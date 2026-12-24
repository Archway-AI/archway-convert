import { afterEach, expect, it, vi } from "vitest";
import {
  evaluateRuleset,
  getSharedConvertKernelWasm,
  loadConvertKernelWasm,
  type EvaluationContext,
  type Ruleset,
} from "../src/index.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it("shares ONE instantiated WASM kernel per process, even for concurrent first callers", async () => {
  const instantiate = vi.spyOn(WebAssembly, "instantiate");
  const kernels = await Promise.all(Array.from({ length: 8 }, () => getSharedConvertKernelWasm()));
  expect(new Set(kernels).size).toBe(1);
  expect(kernels[0]?.backend).toBe("wasm");
  expect(await getSharedConvertKernelWasm()).toBe(kernels[0]);
  expect(instantiate).toHaveBeenCalledTimes(1);
  // loadConvertKernelWasm still hands out isolated instances with their own telemetry.
  const isolated = await loadConvertKernelWasm(undefined, "wasm");
  expect(isolated).not.toBe(kernels[0]);
});

const context: EvaluationContext = {
  cart: { currencyCode: "USD", subtotalCents: 1000, lines: [] },
};

/** Counts how often each rule's priority is read: validation and sorting read it, evaluation does not. */
function countingRuleset(freeze: boolean) {
  const reads = { priority: 0 };
  const rule = (id: string, priority: number) => {
    const target = {
      id,
      match: "all" as const,
      conditions: Object.freeze([]),
      priority,
      action: Object.freeze({
        type: "static_variants" as const,
        variantIds: Object.freeze([`gid://shopify/ProductVariant/${id}`]),
      }),
    };
    return new Proxy(Object.freeze(target), {
      get(t, prop, receiver) {
        if (prop === "priority") reads.priority++;
        return Reflect.get(t, prop, receiver);
      },
    });
  };
  const rules = [rule("1", 5), rule("2", 1), rule("3", 3)];
  const ruleset = {
    id: "rs",
    name: "rs",
    enabled: true,
    version: 1,
    rules: freeze ? Object.freeze(rules) : rules,
  } as unknown as Ruleset;
  return { ruleset: freeze ? Object.freeze(ruleset) : ruleset, reads };
}

it("validates and sorts a deeply frozen ruleset once, not on every evaluation", () => {
  const { ruleset, reads } = countingRuleset(true);
  const first = evaluateRuleset(ruleset, context);
  const afterFirst = reads.priority;
  expect(afterFirst).toBeGreaterThan(0);
  for (let i = 0; i < 5; i++) {
    expect(evaluateRuleset(ruleset, context).matchedRuleIds).toEqual(first.matchedRuleIds);
  }
  expect(reads.priority).toBe(afterFirst);
  expect(first.matchedRuleIds).toEqual(["2", "3", "1"]);
});

it("keeps full per-call validation and sorting for mutable rulesets", () => {
  const { ruleset, reads } = countingRuleset(false);
  evaluateRuleset(ruleset, context);
  const afterFirst = reads.priority;
  evaluateRuleset(ruleset, context);
  expect(reads.priority).toBe(afterFirst * 2);
  // A mutation between calls is honored, never served from a stale plan.
  (ruleset as { rules: Ruleset["rules"] }).rules = ruleset.rules.slice(0, 1);
  expect(evaluateRuleset(ruleset, context).matchedRuleIds).toEqual(["1"]);
});

it("still rejects an invalid frozen ruleset, and keeps rejecting it", () => {
  const bad = Object.freeze({
    id: "bad",
    name: "bad",
    enabled: true,
    version: 1,
    rules: Object.freeze([
      Object.freeze({
        id: "r",
        match: "all",
        conditions: Object.freeze([{ type: "nope" }]),
        action: Object.freeze({ type: "static_variants", variantIds: Object.freeze([]) }),
      }),
    ]),
  }) as unknown as Ruleset;
  expect(() => evaluateRuleset(bad, context)).toThrow(/Invalid ruleset AST/);
  expect(() => evaluateRuleset(bad, context)).toThrow(/Invalid ruleset AST/);
});

it("does not cache a partially frozen ruleset: inner rule, condition and action mutations apply at once", () => {
  const rs = {
    id: "p",
    name: "p",
    enabled: true,
    version: 1,
    rules: [
      {
        id: "a",
        match: "all",
        conditions: [],
        priority: 1,
        action: { type: "static_variants", variantIds: ["gid://shopify/ProductVariant/a"] },
      },
      {
        id: "b",
        match: "all",
        conditions: [],
        priority: 2,
        action: { type: "static_variants", variantIds: ["gid://shopify/ProductVariant/b"] },
      },
    ],
  } as unknown as Ruleset;
  const rules = rs.rules as unknown as Array<Record<string, unknown>>;
  Object.freeze(rs.rules);
  Object.freeze(rs);
  expect(evaluateRuleset(rs, context).matchedRuleIds).toEqual(["a", "b"]);
  rules[0]!.priority = 3;
  expect(evaluateRuleset(rs, context).matchedRuleIds).toEqual(["b", "a"]);
  (rules[1]!.action as { variantIds: string[] }).variantIds = ["gid://shopify/ProductVariant/z"];
  expect(JSON.stringify(evaluateRuleset(rs, context).candidates)).toContain("ProductVariant/z");
  rules[1]!.conditions = [{ type: "customer_total_spent" }];
  expect(() => evaluateRuleset(rs, context)).toThrow(/Invalid ruleset AST/);
  rules[1]!.conditions = [];
  rules[1]!.id = "a";
  expect(() => evaluateRuleset(rs, context)).toThrow(/Invalid ruleset AST|duplicate/i);
});

it("caches a deeply frozen ruleset's plan in the WeakMap and never re-reads it", () => {
  const { ruleset, reads } = countingRuleset(true);
  evaluateRuleset(ruleset, context);
  const afterFirst = reads.priority;
  evaluateRuleset(ruleset, context);
  evaluateRuleset(ruleset, context);
  expect(reads.priority).toBe(afterFirst);
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

it("matches frozen precompiled and mutable uncompiled evaluation across all indexed conditions and actions", () => {
  const baseRuleset: Ruleset = {
    id: "indexed-parity",
    name: "Indexed parity",
    enabled: true,
    version: 1,
    maxResults: 20,
    rules: [
      {
        id: "r-date-country-currency",
        priority: 1,
        match: "all",
        conditions: [
          {
            type: "date_window",
            afterIso: "2026-01-01T00:00:00Z",
            beforeIso: "2027-01-01T00:00:00Z",
          },
          { type: "country_code", operator: "in", countries: ["US", "CA", "GB", "AU", "DE", "FR"] },
          {
            type: "currency_code",
            operator: "in",
            currencies: ["USD", "CAD", "GBP", "EUR", "AUD"],
          },
          { type: "discount_code", operator: "in", codes: ["vip20", "SUMMER"] },
          { type: "cart_attribute", key: "channel", operator: "in", values: ["web", "app"] },
        ],
        action: {
          type: "collection_filter",
          collectionId: "col-a",
          sortBy: "bestselling",
          limit: 3,
        },
      },
      {
        id: "r-line-attr-and-meta",
        priority: 2,
        match: "all",
        conditions: [
          // Duplicate key on line 1 ("yes" then "no") must keep first-match semantics ("yes").
          {
            type: "line_attribute",
            key: "gift",
            operator: "equals",
            value: "yes",
            scope: "any_line",
          },
          {
            type: "line_attribute",
            key: "gift",
            operator: "equals",
            value: "no",
            scope: "no_line",
          },
          {
            type: "product_metafield",
            namespace: "custom",
            key: "tier",
            operator: "in",
            values: ["gold", "platinum"],
            scope: "any_line",
          },
          {
            type: "inventory_level",
            min: 5,
            scope: "any_matching",
            variantIds: ["v-cat-1", "v-line-1"],
          },
        ],
        action: {
          type: "metafield_references",
          namespace: "custom",
          key: "upsell",
          referenceType: "product",
          source: "cart_lines",
          limit: 2,
        },
      },
    ],
  };

  const evalContext: EvaluationContext = {
    nowIso: "2026-06-15T12:00:00Z",
    countryCode: "us",
    appliedDiscountCodes: ["VIP20"],
    cartAttributes: [
      { key: "channel", value: "web" },
      { key: "channel", value: "pos" },
    ],
    cart: {
      currencyCode: "usd",
      subtotalCents: 10_000,
      lines: [
        {
          lineId: "l1",
          productId: "p1",
          variantId: "v-line-1",
          quantity: 1,
          unitPriceCents: 5000,
          inventoryQuantity: 2,
          attributes: [
            { key: "gift", value: "yes" },
            { key: "gift", value: "no" },
          ],
          metafields: [
            { namespace: "custom", key: "tier", value: "gold" },
            { namespace: "custom", key: "upsell", value: '["p-ref"]' },
          ],
        },
        {
          lineId: "l2",
          productId: "p2",
          variantId: "v-line-2",
          quantity: 1,
          unitPriceCents: 5000,
          inventoryQuantity: 10,
        },
      ],
    },
    catalog: [
      {
        productId: "p-cat-1",
        variantId: "v-cat-1",
        priceCents: 2000,
        collectionIds: ["col-a", "col-a"],
        available: true,
        inventoryQuantity: 8,
        bestsellerRank: 2,
      },
      {
        productId: "p-ref",
        variantId: "v-ref-1",
        priceCents: 1500,
        collectionIds: ["col-b"],
        available: true,
        bestsellerRank: 1,
      },
    ],
  };

  const frozen = deepFreeze(structuredClone(baseRuleset));
  const mutable = structuredClone(baseRuleset);
  const resMutable = evaluateRuleset(mutable, evalContext);
  const resFrozenCold = evaluateRuleset(frozen, evalContext);
  const resFrozenWarm = evaluateRuleset(frozen, evalContext);

  expect(resFrozenCold.matchedRuleIds).toEqual(["r-date-country-currency", "r-line-attr-and-meta"]);
  expect(resFrozenCold.matchedRuleIds).toEqual(resMutable.matchedRuleIds);
  expect(resFrozenWarm.matchedRuleIds).toEqual(resMutable.matchedRuleIds);
  expect(resFrozenCold.candidates).toEqual(resMutable.candidates);
  expect(resFrozenWarm.candidates).toEqual(resMutable.candidates);
  // Duplicate collectionIds on a catalog item must not duplicate candidates.
  expect(resFrozenWarm.candidates.map((c) => c.variantId)).toEqual(["v-cat-1", "v-ref-1"]);

  // Split lines sharing the same variantId must evaluate against raw line count across all three scopes.
  const splitRuleset: Ruleset = deepFreeze({
    id: "split-lines",
    name: "Split lines",
    enabled: true,
    version: 1,
    maxResults: 10,
    rules: [
      {
        id: "r-any",
        priority: 1,
        match: "all",
        conditions: [
          {
            type: "line_attribute",
            key: "engrave",
            operator: "equals",
            value: "yes",
            scope: "any_line",
          },
        ],
        action: { type: "static_variants", variantIds: ["v-any"] },
      },
      {
        id: "r-all",
        priority: 2,
        match: "all",
        conditions: [
          {
            type: "line_attribute",
            key: "engrave",
            operator: "equals",
            value: "yes",
            scope: "all_lines",
          },
        ],
        action: { type: "static_variants", variantIds: ["v-all"] },
      },
      {
        id: "r-none",
        priority: 3,
        match: "all",
        conditions: [
          {
            type: "line_attribute",
            key: "engrave",
            operator: "equals",
            value: "yes",
            scope: "no_line",
          },
        ],
        action: { type: "static_variants", variantIds: ["v-none"] },
      },
      {
        id: "r-not-exists-any",
        priority: 4,
        match: "all",
        conditions: [
          { type: "line_attribute", key: "engrave", operator: "not_exists", scope: "any_line" },
        ],
        action: { type: "static_variants", variantIds: ["v-ne-any"] },
      },
    ],
  });
  const splitCtx: EvaluationContext = {
    cart: {
      currencyCode: "USD",
      subtotalCents: 4000,
      lines: [
        {
          lineId: "split-1",
          productId: "p-same",
          variantId: "v-same",
          quantity: 1,
          unitPriceCents: 2000,
          attributes: [{ key: "engrave", value: "yes" }],
        },
        {
          lineId: "split-2",
          productId: "p-same",
          variantId: "v-same",
          quantity: 1,
          unitPriceCents: 2000,
        },
      ],
    },
  };
  expect(evaluateRuleset(splitRuleset, splitCtx).matchedRuleIds).toEqual([
    "r-any",
    "r-not-exists-any",
  ]);
});
