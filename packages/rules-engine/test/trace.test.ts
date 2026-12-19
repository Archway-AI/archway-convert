import { describe, expect, it } from "vitest";
import * as reference from "../src/evaluator.ts";
import { traceRuleset, type RulesetTraceResult } from "../src/trace.ts";
import type {
  EvaluationContext,
  EvaluationResult,
  Rule,
  RuleAction,
  Ruleset,
} from "../src/types.ts";
import { rulesCases } from "./evaluator-cases.ts";

function projection(result: EvaluationResult | RulesetTraceResult) {
  return {
    rulesetId: result.rulesetId,
    matchedRuleIds: result.matchedRuleIds,
    usedFallback: result.usedFallback,
    candidates: result.candidates,
    copyOverride: result.copyOverride,
  };
}

function expectParity(ruleset: Ruleset, context: EvaluationContext): RulesetTraceResult {
  const trace = traceRuleset(ruleset, context);
  expect(projection(trace)).toEqual(projection(reference.evaluateRuleset(ruleset, context)));
  return trace;
}

describe("traceRuleset parity with evaluateRuleset", () => {
  // Every evaluator case runs against the trace's projection, so the trace meets the same expectations.
  describe("as the evaluator", () =>
    rulesCases({
      validateRulesetAst: reference.validateRulesetAst,
      evaluateRuleset: (ruleset, context) => {
        const {
          rules: _rules,
          fallback: _fallback,
          enabled: _enabled,
          suppressedByRuleId: _s,
          ...rest
        } = traceRuleset(ruleset, context);
        return rest;
      },
    }));

  // And every case the suite evaluates is compared call-for-call with the reference evaluator.
  describe("call-for-call", () =>
    rulesCases({
      validateRulesetAst: reference.validateRulesetAst,
      evaluateRuleset: (ruleset, context) => {
        let expected: EvaluationResult;
        try {
          expected = reference.evaluateRuleset(ruleset, context);
        } catch (error) {
          expect(() => traceRuleset(ruleset, context)).toThrow((error as Error).message);
          throw error;
        }
        expect(projection(traceRuleset(ruleset, context))).toEqual(projection(expected));
        return expected;
      },
    }));
});

const line = (
  variantId: string,
  productId: string,
  extra: Partial<EvaluationContext["cart"]["lines"][number]> = {},
) => ({
  lineId: `line-${variantId}`,
  productId,
  variantId,
  quantity: 1,
  unitPriceCents: 2000,
  ...extra,
});

const SECRET_EMAIL = "shopper@example.test";
const SECRET_PHONE = "+1 555 010 9999";
const SECRET_CARD = "4111111111111111";

function makeContext(overrides: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    nowIso: "2026-06-01T12:00:00Z",
    cart: {
      currencyCode: "USD",
      subtotalCents: 4000,
      lines: [
        line("v-shirt", "p-shirt", {
          tags: ["tee"],
          collectionIds: ["c-tops"],
          attributes: [{ key: "gift_email", value: SECRET_EMAIL }],
          metafields: [
            { namespace: "custom", key: "pairs", value: '["v-cap","v-sold","v-shirt"]' },
          ],
        }),
        line("v-mug", "p-mug", { unitPriceCents: 1000, tags: ["mug"] }),
      ],
    },
    cartAttributes: [{ key: "phone", value: SECRET_PHONE }],
    appliedDiscountCodes: [SECRET_CARD],
    customer: { tags: [SECRET_EMAIL], totalSpentCents: 98_765 },
    utm: { utm_source: SECRET_EMAIL },
    countryCode: "us",
    catalog: [
      {
        productId: "p-cap",
        variantId: "v-cap",
        priceCents: 1500,
        collectionIds: ["c-acc"],
        available: true,
        bestsellerRank: 1,
      },
      {
        productId: "p-sold",
        variantId: "v-sold",
        priceCents: 1500,
        collectionIds: ["c-acc"],
        available: false,
      },
      {
        productId: "p-lux",
        variantId: "v-lux",
        priceCents: 90_000,
        collectionIds: ["c-acc"],
        available: true,
      },
      {
        productId: "p-sock",
        variantId: "v-sock",
        priceCents: 900,
        collectionIds: ["c-acc"],
        available: true,
        bestsellerRank: 2,
      },
      {
        productId: "p-pin",
        variantId: "v-pin",
        priceCents: 500,
        collectionIds: ["c-acc"],
        available: true,
        bestsellerRank: 3,
      },
      {
        productId: "p-hat",
        variantId: "v-hat",
        priceCents: 700,
        collectionIds: ["c-other"],
        available: true,
      },
    ],
    copurchaseEdges: [
      {
        sourceProductId: "p-shirt",
        targetProductId: "p-cap",
        targetVariantId: "v-cap",
        cooccurrenceCount: 50,
        support: 0.2,
        confidence: 0.6,
        lift: 2,
      },
      {
        sourceProductId: "p-shirt",
        targetProductId: "p-sock",
        targetVariantId: "v-sock",
        cooccurrenceCount: 5,
        support: 0.2,
        confidence: 0.05,
        lift: 1,
      },
      {
        sourceProductId: "p-shirt",
        targetProductId: "p-pin",
        targetVariantId: "v-pin",
        cooccurrenceCount: 5,
        support: 0.001,
        confidence: 0.5,
        lift: 1,
      },
      {
        sourceProductId: "p-shirt",
        targetProductId: "p-mug",
        targetVariantId: "v-mug",
        cooccurrenceCount: 9,
        support: 0.3,
        confidence: 0.7,
        lift: 1,
      },
      {
        sourceProductId: "p-other",
        targetProductId: "p-hat",
        targetVariantId: "v-hat",
        cooccurrenceCount: 9,
        support: 0.3,
        confidence: 0.7,
        lift: 1,
      },
    ],
    ...overrides,
  };
}

const rule = (id: string, action: RuleAction, extra: Partial<Rule> = {}): Rule => ({
  id,
  match: "all",
  conditions: [],
  action,
  ...extra,
});

const ruleset = (rules: Rule[], extra: Partial<Ruleset> = {}): Ruleset => ({
  id: "rs-trace",
  name: "trace",
  version: 1,
  enabled: true,
  rules,
  ...extra,
});

const reasons = (trace: RulesetTraceResult, index = 0) =>
  trace.rules[index]!.action!.dropped.map((d) => `${d.variantId ?? "-"}:${d.reason}`);

describe("traceRuleset explanations", () => {
  it("keeps an unknown countryCode unknown through groups and only short-circuits on known values", () => {
    const usOnly = { type: "country_code", operator: "in", countries: ["US"] } as const;
    const trace = expectParity(
      ruleset([
        rule(
          "r",
          { type: "static_variants", variantIds: ["v-cap"] },
          {
            conditions: [
              {
                type: "group",
                match: "not",
                conditions: [usOnly, { type: "cart_subtotal", maxCents: 1 }],
              },
              {
                type: "group",
                match: "all",
                conditions: [usOnly, { type: "cart_subtotal", maxCents: 1 }, usOnly],
              },
              {
                type: "group",
                match: "any",
                conditions: [usOnly, { type: "cart_subtotal", minCents: 1 }, usOnly],
              },
            ],
            match: "any",
          },
        ),
      ]),
      makeContext({ countryCode: undefined }),
    );
    const [nor, and, or] = trace.rules[0]!.conditions;
    expect(trace.rules[0]!.status).toBe("matched");
    expect(nor).toMatchObject({ type: "group", passed: false });
    expect(nor!.conditions!.map((c) => [c.passed, c.shortCircuited ?? false])).toEqual([
      [false, false],
      [false, false],
    ]);
    expect(nor!.conditions![0]!.detail).toBe("country=unknown; operator=in [US]");
    expect(and).toMatchObject({ type: "group", passed: false });
    expect(and!.conditions!.map((c) => [c.passed, c.shortCircuited ?? false])).toEqual([
      [false, false],
      [false, false],
      [false, true],
    ]);
    expect(or).toMatchObject({ type: "group", passed: true });
    expect(or!.conditions!.map((c) => [c.passed, c.shortCircuited ?? false])).toEqual([
      [false, false],
      [true, false],
      [false, true],
    ]);
  });

  it("explains static drops: already in cart, duplicates and maxResults", () => {
    const trace = expectParity(
      ruleset(
        [
          rule("r1", { type: "static_variants", variantIds: ["v-cap"] }),
          rule("r2", {
            type: "static_variants",
            variantIds: ["v-shirt", "v-cap", "v-sock", "v-sock", "v-pin"],
          }),
          rule("r3", { type: "static_variants", variantIds: ["v-hat"] }),
        ],
        { maxResults: 2 },
      ),
      makeContext(),
    );
    expect(trace.rules.map((r) => r.status)).toEqual(["matched", "matched", "skipped_max_results"]);
    expect(reasons(trace, 1)).toEqual([
      "v-shirt:already_in_cart",
      "v-cap:duplicate_variant",
      "v-sock:max_results_reached",
      "v-pin:max_results_reached",
    ]);
    expect(trace.rules[1]!.action!.accepted).toEqual([{ variantId: "v-sock", score: 1 / 3 }]);
  });

  it("explains collection filter drops in engine order", () => {
    const trace = expectParity(
      ruleset([
        rule("r", {
          type: "collection_filter",
          collectionId: "c-acc",
          maxPriceCents: 10_000,
          limit: 2,
        }),
      ]),
      makeContext(),
    );
    expect(reasons(trace)).toEqual([
      "v-sold:out_of_stock",
      "v-lux:price_out_of_range",
      "v-hat:collection_mismatch",
      "v-pin:action_limit_reached",
    ]);
    expect(trace.candidates.map((c) => c.variantId)).toEqual(["v-cap", "v-sock"]);
  });

  it("reports an empty catalog and an unmatched collection", () => {
    const empty = expectParity(
      ruleset([rule("r", { type: "collection_filter", collectionId: "c-acc" })]),
      makeContext({ catalog: [] }),
    );
    expect(reasons(empty)).toEqual(["-:no_matching_catalog_items"]);
    const none = expectParity(
      ruleset([rule("r", { type: "collection_filter", collectionId: "c-none" })]),
      makeContext(),
    );
    expect(reasons(none).at(-1)).toBe("-:no_matching_catalog_items");
  });

  it("explains copurchase thresholds, source mismatches, cart exclusion and limits", () => {
    const trace = expectParity(
      ruleset([
        rule("r", {
          type: "copurchase",
          minConfidence: 0.1,
          minSupport: 0.01,
          limit: 1,
          source: "highest_value_item",
        }),
      ]),
      makeContext({
        copurchaseEdges: [
          ...makeContext().copurchaseEdges!,
          {
            sourceProductId: "p-shirt",
            targetProductId: "p-hat",
            targetVariantId: "v-hat",
            cooccurrenceCount: 1,
            support: 0.3,
            confidence: 0.2,
            lift: 1,
          },
        ],
      }),
    );
    expect(reasons(trace)).toEqual([
      "v-sock:below_confidence_threshold",
      "v-pin:below_support_threshold",
      "v-mug:already_in_cart",
      "v-hat:no_matching_cart_line",
      "v-hat:action_limit_reached",
    ]);
    const emptyCart = expectParity(
      ruleset([rule("r", { type: "copurchase" })]),
      makeContext({ cart: { currencyCode: "USD", subtotalCents: 0, lines: [] } }),
    );
    expect(reasons(emptyCart)).toEqual(["-:no_matching_cart_line"]);
    const noEdges = expectParity(
      ruleset([rule("r", { type: "copurchase" })]),
      makeContext({ copurchaseEdges: [] }),
    );
    expect(reasons(noEdges)).toEqual(["-:no_matching_catalog_items"]);
  });

  it("explains metafield references, product references and upgrades", () => {
    const refs = expectParity(
      ruleset([
        rule("r", { type: "metafield_references", namespace: "custom", key: "pairs", limit: 5 }),
      ]),
      makeContext(),
    );
    expect(reasons(refs)).toEqual(["v-sold:out_of_stock", "v-shirt:already_in_cart"]);
    const missing = expectParity(
      ruleset([rule("r", { type: "metafield_references", namespace: "custom", key: "absent" })]),
      makeContext(),
    );
    expect(reasons(missing)).toEqual(["-:no_matching_cart_line"]);
    const products = expectParity(
      ruleset([
        rule("r", {
          type: "metafield_references",
          namespace: "custom",
          key: "pairs",
          referenceType: "product",
        }),
      ]),
      makeContext(),
    );
    expect(reasons(products)).toEqual([
      "-:no_matching_catalog_items",
      "-:no_matching_catalog_items",
      "-:no_matching_catalog_items",
    ]);
    const upgrade = expectParity(
      ruleset([
        rule("r", {
          type: "variant_upgrade",
          upgrades: [
            { fromVariantId: "v-shirt", toVariantId: "v-lux" },
            { fromProductTag: "missing", toVariantId: "v-cap" },
            { fromVariantId: "v-shirt", toVariantId: "v-mug" },
          ],
        }),
      ]),
      makeContext(),
    );
    expect(reasons(upgrade)).toEqual(["v-cap:no_matching_cart_line", "v-mug:already_in_cart"]);
  });

  it("explains no_products suppression and skips later rules", () => {
    const trace = expectParity(
      ruleset(
        [
          rule("offer", { type: "static_variants", variantIds: ["v-cap"] }, { priority: 1 }),
          rule(
            "kill",
            { type: "no_products" },
            { priority: 2, conditions: [{ type: "cart_subtotal", minCents: 1 }] },
          ),
          rule("late", { type: "static_variants", variantIds: ["v-pin"] }, { priority: 3 }),
        ],
        { fallbackAction: { type: "static_variants", variantIds: ["v-sock"] } },
      ),
      makeContext(),
    );
    expect(trace.suppressedByRuleId).toBe("kill");
    expect(trace.candidates).toEqual([]);
    expect(trace.fallback).toBeUndefined();
    expect(trace.rules.map((r) => r.status)).toEqual(["matched", "matched", "skipped_after_stop"]);
    expect(trace.rules[1]!.action).toMatchObject({
      suppressedAll: true,
      dropped: [{ variantId: "v-cap", reason: "no_products_suppression" }],
    });
  });

  it("orders by priority, honors stopOnMatch and traces the fallback", () => {
    const trace = expectParity(
      ruleset(
        [
          rule(
            "b",
            { type: "static_variants", variantIds: ["v-shirt"] },
            { priority: 5, stopOnMatch: true },
          ),
          rule(
            "a",
            { type: "static_variants", variantIds: ["v-pin"] },
            { priority: 1, conditions: [{ type: "cart_subtotal", minCents: 999_999 }] },
          ),
          rule("c", { type: "static_variants", variantIds: ["v-cap"] }, { priority: 9 }),
        ],
        {
          fallbackAction: {
            type: "static_variants",
            variantIds: ["v-sock"],
            copyOverride: { heading: "Pairs well" },
          },
        },
      ),
      makeContext(),
    );
    expect(trace.rules.map((r) => `${r.ruleId}:${r.status}`)).toEqual([
      "a:not_matched",
      "b:matched",
      "c:skipped_after_stop",
    ]);
    expect(trace.usedFallback).toBe(true);
    expect(trace.fallback?.accepted).toEqual([{ variantId: "v-sock", score: 1 }]);
    expect(trace.copyOverride).toEqual({ heading: "Pairs well" });
    const suppressingFallback = expectParity(
      ruleset([], { fallbackAction: { type: "no_products" } }),
      makeContext(),
    );
    expect(suppressingFallback.fallback).toEqual({
      actionType: "no_products",
      accepted: [],
      dropped: [],
      suppressedAll: true,
    });
  });

  it("returns an empty trace for a disabled ruleset", () => {
    const trace = expectParity(
      ruleset([rule("r", { type: "static_variants", variantIds: ["v-cap"] })], { enabled: false }),
      makeContext(),
    );
    expect(trace).toMatchObject({ enabled: false, rules: [], candidates: [] });
  });

  it("explains every condition type with short-circuiting and no PII", () => {
    const trace = expectParity(
      ruleset([
        rule(
          "everything",
          { type: "static_variants", variantIds: ["v-cap"] },
          {
            match: "any",
            conditions: [
              {
                type: "group",
                match: "all",
                conditions: [
                  { type: "cart_attribute", key: "phone", operator: "equals", value: "x" },
                  { type: "line_attribute", key: "gift_email", operator: "contains", value: "@" },
                ],
              },
              {
                type: "group",
                match: "not",
                conditions: [{ type: "utm_param", param: "utm_source", operator: "exists" }],
              },
              { type: "discount_code", operator: "in", codes: ["NOPE"] },
              { type: "customer_tag", operator: "any", tags: ["vip"] },
              { type: "customer_total_spent", minCents: 100_000 },
              { type: "product_metafield", namespace: "custom", key: "pairs", operator: "exists" },
              { type: "cart_subtotal", minCents: 1 },
              { type: "date_window", afterIso: "2026-01-01" },
              {
                type: "cart_contains_product",
                operator: "all",
                productIds: ["p-shirt", "p-missing"],
              },
              { type: "cart_contains_variant", operator: "any", variantIds: ["v-shirt"] },
              { type: "cart_contains_collection", operator: "any", collectionIds: ["c-tops"] },
              { type: "cart_contains_tag", operator: "none", tags: ["tee"] },
              { type: "cart_contains_sku", operator: "any", skus: ["SKU"] },
              { type: "scoped_cart_quantity", requiredTag: "tee", min: 1 },
              { type: "scoped_cart_subtotal", requiredCollectionId: "c-tops", minCents: 1 },
              { type: "cart_line_count", mode: "total_quantity", min: 2 },
              { type: "inventory_level", min: 1 },
              { type: "customer_subscriber", isSubscriber: true },
              { type: "customer_order_count", min: 1 },
              { type: "country_code", operator: "in", countries: ["US"] },
              { type: "currency_code", operator: "in", currencies: ["USD"] },
            ],
          },
        ),
      ]),
      makeContext(),
    );
    const top = trace.rules[0]!.conditions;
    expect(top[0]).toMatchObject({ type: "group", passed: false });
    expect(top[0]!.conditions![1]).toMatchObject({ shortCircuited: true });
    expect(top.findIndex((c) => c.passed)).toBe(5);
    expect(top.slice(6).every((c) => c.shortCircuited)).toBe(true);
    expect(top.slice(0, 6).every((c) => !c.shortCircuited)).toBe(true);
    expect(top[6]!.detail).toBe("subtotalCents=4000; required min=1");
    expect(top[8]!.detail).toContain("missing=[p-missing]");
    expect(top[4]!.detail).toBe(
      "customer total spent below minCents (min=100000); amount redacted",
    );
    const text = JSON.stringify(trace);
    for (const secret of [SECRET_EMAIL, SECRET_PHONE, SECRET_CARD, "98765"])
      expect(text).not.toContain(secret);
  });
});
