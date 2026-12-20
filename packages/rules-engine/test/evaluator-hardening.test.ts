import { describe, expect, it } from "vitest";
import { evaluateRuleset, validateRulesetAst } from "../src/index.ts";
import type { Condition, EvaluationContext, Ruleset } from "../src/types.ts";

const offer = { type: "static_variants", variantIds: ["offered"] } as const;
const ruleset = (conditions: readonly Condition[], match: "all" | "any" = "all"): Ruleset => ({
  id: "rs",
  version: 1,
  name: "rs",
  enabled: true,
  rules: [{ id: "rule", match, conditions, action: offer }],
});
const line = { lineId: "a", productId: "p", variantId: "v", quantity: 1, unitPriceCents: 100 };
const context: EvaluationContext = {
  cart: { currencyCode: "USD", lines: [line], subtotalCents: 100 },
};
const matched = (rs: Ruleset, ctx: EvaluationContext = context) =>
  evaluateRuleset(rs, ctx).matchedRuleIds;

describe("validateRulesetAst (L-5)", () => {
  it.each([
    [
      "rule match",
      { ...ruleset([]), rules: [{ ...ruleset([]).rules[0]!, match: "not" as "all" }] },
      'rules[0].match must be "all" or "any"',
    ],
    [
      "rule match",
      { ...ruleset([]), rules: [{ ...ruleset([]).rules[0]!, match: "xor" as "all" }] },
      'rules[0].match must be "all" or "any"',
    ],
    [
      "group match",
      ruleset([
        {
          type: "group",
          match: "xor" as "all",
          conditions: [{ type: "cart_subtotal", minCents: 0 }],
        },
      ]),
      'rules[0].conditions[0]: invalid match "xor"',
    ],
    [
      "set operator",
      ruleset([{ type: "cart_contains_product", operator: "some" as "any", productIds: ["p"] }]),
      'rules[0].conditions[0]: invalid operator "some"',
    ],
    [
      "customer tag operator",
      ruleset([{ type: "customer_tag", operator: undefined as unknown as "any", tags: ["vip"] }]),
      'rules[0].conditions[0]: invalid operator "undefined"',
    ],
  ])("rejects an invalid %s", (_label, rs, error) => {
    expect(validateRulesetAst(rs)).toContain(error);
    expect(() => evaluateRuleset(rs, context)).toThrow(error);
  });

  it("counts nested group nodes toward the 2,048-node budget", () => {
    const leaf: Condition = { type: "cart_subtotal", minCents: 0 };
    const group = (n: number): Condition => ({
      type: "group",
      match: "all",
      conditions: Array.from({ length: n }, () => leaf),
    });
    // One group plus 2,047 leaves is exactly 2,048 nodes.
    expect(validateRulesetAst(ruleset([group(2047)]))).toEqual([]);
    expect(validateRulesetAst(ruleset([group(2047), leaf]))).toEqual([
      "rules[0].conditions[1]: ruleset exceeds max AST node count (2048)",
    ]);
  });

  it.each(["2024-13-01", "2024-02-30", "2024-01-01T00:00:00", "2024-01-01T24:00:00Z", "yesterday"])(
    "rejects the date_window bound %s",
    (iso) => {
      expect(validateRulesetAst(ruleset([{ type: "date_window", beforeIso: iso }]))).toEqual([
        "rules[0].conditions[0]: beforeIso must be an ISO date or zoned timestamp",
      ]);
    },
  );
});

describe("numeric context fields (L-5)", () => {
  it.each([
    [
      "a NaN subtotal",
      { cart: { ...context.cart, subtotalCents: Number.NaN } },
      "Invalid cart.subtotalCents",
    ],
    [
      "an infinite subtotal",
      { cart: { ...context.cart, subtotalCents: Infinity } },
      "Invalid cart.subtotalCents",
    ],
    [
      "an infinite order count",
      { ...context, customer: { orderCount: Infinity } },
      "Invalid customer.orderCount",
    ],
    [
      "a NaN order count",
      { ...context, customer: { orderCount: Number.NaN } },
      "Invalid customer.orderCount",
    ],
    [
      "a total quantity past MAX_SAFE_INTEGER",
      {
        cart: {
          ...context.cart,
          lines: [
            { ...line, quantity: Number.MAX_SAFE_INTEGER },
            { ...line, lineId: "b", quantity: 2 },
          ],
        },
      },
      "Invalid cart total quantity",
    ],
  ])("fails closed on %s", (_label, ctx, message) => {
    expect(() =>
      matched(ruleset([{ type: "cart_line_count", min: 0 }]), ctx as EvaluationContext),
    ).toThrow(message);
  });

  it("accepts zero and MAX_SAFE_INTEGER", () => {
    const ctx = {
      cart: { ...context.cart, subtotalCents: Number.MAX_SAFE_INTEGER },
      customer: { orderCount: 0 },
    };
    expect(matched(ruleset([{ type: "customer_order_count", max: 0 }]), ctx)).toEqual(["rule"]);
  });
});

describe("utm_param (L-5)", () => {
  it.each(["toString", "constructor", "__proto__", "hasOwnProperty"])(
    "never reads the inherited %s key",
    (param) => {
      const rs = ruleset([{ type: "utm_param", param: param as "utm_source", operator: "exists" }]);
      expect(matched(rs, { ...context, utm: {} })).toEqual([]);
    },
  );

  it("still reads an own key", () => {
    const rs = ruleset([
      { type: "utm_param", param: "utm_source", operator: "equals", value: "ig" },
    ]);
    expect(matched(rs, { ...context, utm: { utm_source: "ig" } })).toEqual(["rule"]);
  });
});

describe("copurchase ranking (L-5)", () => {
  const edge = (variant: string, confidence: number, extra: Record<string, number> = {}) => ({
    sourceProductId: "p",
    targetProductId: `t-${variant}`,
    targetVariantId: variant,
    cooccurrenceCount: 10,
    support: 0.1,
    confidence,
    lift: 1,
    ...extra,
  });
  const rs: Ruleset = {
    ...ruleset([]),
    rules: [
      {
        id: "rule",
        match: "all",
        conditions: [],
        action: { type: "copurchase", source: "cart_products" },
      },
    ],
  };

  it("skips non-finite edge metrics so the order never depends on input order", () => {
    const edges = [
      edge("nan", Number.NaN),
      edge("b", 0.5),
      edge("inf", Infinity),
      edge("a", 0.5),
      edge("count", 0.9, { cooccurrenceCount: Infinity }),
      edge("support", 0.9, { support: Number.NaN }),
      edge("c", 0.7),
    ];
    const ids = (list: typeof edges) =>
      evaluateRuleset(rs, { ...context, copurchaseEdges: list }).candidates.map((c) => c.variantId);
    expect(ids(edges)).toEqual(["c", "a", "b"]);
    expect(ids(edges.toReversed())).toEqual(["c", "a", "b"]);
  });
});

describe("rulesetPlan freeze check (L-5)", () => {
  it("handles a deeply nested frozen graph without overflowing the stack", () => {
    // Freeze the chain bottom-up so deepFreeze below never has to recurse into it.
    let nested: object = Object.freeze({});
    for (let i = 0; i < 200_000; i++) nested = Object.freeze({ nested });
    const deepFreeze = <T>(value: T): T => {
      if (value && typeof value === "object" && !Object.isFrozen(value)) {
        for (const child of Object.values(value)) deepFreeze(child);
        Object.freeze(value);
      }
      return value;
    };
    const rs = deepFreeze({
      ...ruleset([{ type: "cart_subtotal", minCents: 0 }]),
      metadata: nested,
    }) as unknown as Ruleset;
    expect(() => evaluateRuleset(rs, context)).not.toThrow();
    expect(matched(rs)).toEqual(["rule"]);
  });
});
