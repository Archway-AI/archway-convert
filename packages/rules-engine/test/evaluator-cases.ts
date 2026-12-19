import { expect, it } from "vitest";
import type { EvaluationContext, Ruleset } from "../src/types.ts";

function makeBaseContext(overrides: Partial<EvaluationContext> = {}): EvaluationContext {
  return {
    cart: {
      currencyCode: "USD",
      subtotalCents: 6500,
      lines: [
        {
          lineId: "line-1",
          productId: "prod-book-soft",
          variantId: "var-book-soft-1",
          sku: "BK-SOFT-001",
          quantity: 1,
          unitPriceCents: 3500,
          collectionIds: ["col-books", "col-bestsellers"],
          tags: ["softcover", "personalized"],
          attributes: [
            { key: "Character", value: "Ava" },
            { key: "Dedication", value: "Happy Birthday" },
          ],
        },
        {
          lineId: "line-2",
          productId: "prod-plush",
          variantId: "var-plush-1",
          sku: "PLUSH-001",
          quantity: 1,
          unitPriceCents: 3000,
          collectionIds: ["col-gifts"],
          tags: ["plush"],
          attributes: [],
        },
      ],
    },
    customer: {
      tags: ["vip", "parent"],
      isSubscriber: false,
      orderCount: 2,
    },
    countryCode: "US",
    utm: {
      utm_source: "meta",
      utm_medium: "paid_social",
      utm_campaign: "holiday_2026",
      path: "/collections/personalized-books",
    },
    catalog: [
      {
        productId: "prod-gift-wrap",
        variantId: "var-gift-wrap",
        priceCents: 599,
        collectionIds: ["col-addons"],
        available: true,
        bestsellerRank: 1,
      },
      {
        productId: "prod-book-hard",
        variantId: "var-book-hard-1",
        priceCents: 4500,
        collectionIds: ["col-books"],
        available: true,
        bestsellerRank: 2,
      },
      {
        productId: "prod-sibling-book",
        variantId: "var-sibling-book-1",
        priceCents: 3900,
        collectionIds: ["col-books", "col-bestsellers"],
        available: true,
        bestsellerRank: 3,
      },
      {
        productId: "prod-bookmark",
        variantId: "var-bookmark-1",
        priceCents: 800,
        collectionIds: ["col-addons", "col-bestsellers"],
        available: true,
        bestsellerRank: 4,
      },
      {
        productId: "prod-sold-out",
        variantId: "var-sold-out-1",
        priceCents: 1200,
        collectionIds: ["col-addons"],
        available: false,
        bestsellerRank: 1,
      },
    ],
    copurchaseEdges: [
      {
        sourceProductId: "prod-book-soft",
        targetProductId: "prod-sibling-book",
        targetVariantId: "var-sibling-book-1",
        cooccurrenceCount: 240,
        support: 0.18,
        confidence: 0.44,
        lift: 2.9,
      },
      {
        sourceProductId: "prod-book-soft",
        targetProductId: "prod-plush",
        targetVariantId: "var-plush-1",
        cooccurrenceCount: 300,
        support: 0.25,
        confidence: 0.55,
        lift: 3.1,
      },
      {
        sourceProductId: "prod-plush",
        targetProductId: "prod-bookmark",
        targetVariantId: "var-bookmark-1",
        cooccurrenceCount: 95,
        support: 0.08,
        confidence: 0.28,
        lift: 1.7,
      },
    ],
    ...overrides,
  };
}

export function rulesCases({
  evaluateRuleset,
  validateRulesetAst,
}: Pick<typeof import("../src/evaluator.ts"), "evaluateRuleset" | "validateRulesetAst">) {
  it("evaluates cart product/collection/tag/sku/subtotal/line-count and line custom attributes", () => {
    const ruleset: Ruleset = {
      id: "rs-gift-wrap",
      name: "Gift Wrap Add-On",
      version: 1,
      enabled: true,
      maxResults: 3,
      rules: [
        {
          id: "r-gift-wrap",
          priority: 10,
          match: "all",
          conditions: [
            { type: "cart_contains_product", operator: "any", productIds: ["prod-book-soft"] },
            { type: "cart_contains_collection", operator: "any", collectionIds: ["col-books"] },
            { type: "cart_contains_tag", operator: "all", tags: ["softcover", "personalized"] },
            { type: "cart_contains_sku", operator: "any", skus: ["BK-SOFT-001"] },
            { type: "cart_subtotal", minCents: 5000, maxCents: 10000 },
            { type: "cart_line_count", min: 2, max: 5, mode: "total_quantity" },
            { type: "line_attribute", key: "Character", operator: "exists", scope: "any_line" },
            {
              type: "line_attribute",
              key: "_gift_wrap",
              operator: "equals",
              value: "true",
              scope: "no_line",
            },
          ],
          action: {
            type: "static_variants",
            variantIds: ["var-gift-wrap", "var-plush-1"],
            excludeInCart: true,
            customAttributes: [{ key: "_gift_wrap", value: "true" }],
            badge: "Most Popular",
          },
        },
      ],
    };

    const result = evaluateRuleset(ruleset, makeBaseContext());
    expect(result.matchedRuleIds).toEqual(["r-gift-wrap"]);
    // var-plush-1 is already in cart and must be excluded automatically.
    expect(result.candidates).toEqual([
      {
        variantId: "var-gift-wrap",
        sourceRuleId: "r-gift-wrap",
        actionType: "static_variants",
        score: 1,
        customAttributes: [{ key: "_gift_wrap", value: "true" }],
        badge: "Most Popular",
      },
    ]);
  });

  it("hides gift wrap offer once a cart line carries _gift_wrap=true", () => {
    const ruleset: Ruleset = {
      id: "rs-gift-wrap",
      name: "Gift Wrap Add-On",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-gift-wrap",
          match: "all",
          conditions: [
            {
              type: "line_attribute",
              key: "_gift_wrap",
              operator: "equals",
              value: "true",
              scope: "no_line",
            },
          ],
          action: {
            type: "static_variants",
            variantIds: ["var-gift-wrap"],
          },
        },
      ],
    };

    const base = makeBaseContext();
    const withGiftWrap = makeBaseContext({
      cart: {
        ...base.cart,
        lines: [
          ...base.cart.lines,
          {
            lineId: "line-3",
            productId: "prod-gift-wrap",
            variantId: "var-gift-wrap",
            sku: "GIFT-WRAP",
            quantity: 1,
            unitPriceCents: 599,
            collectionIds: ["col-addons"],
            tags: ["addon"],
            attributes: [{ key: "_gift_wrap", value: "true" }],
          },
        ],
      },
    });

    const result = evaluateRuleset(ruleset, withGiftWrap);
    expect(result.matchedRuleIds).toEqual([]);
    expect(result.candidates).toEqual([]);
  });

  it("evaluates customer tags, subscriber status, order count, country, currency, UTM, and nested groups", () => {
    const ruleset: Ruleset = {
      id: "rs-targeted",
      name: "Targeted Offer",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-meta-us-vip",
          match: "all",
          conditions: [
            { type: "customer_tag", operator: "any", tags: ["vip"] },
            { type: "customer_subscriber", isSubscriber: false },
            { type: "customer_order_count", min: 1, max: 5 },
            { type: "country_code", operator: "in", countries: ["us", "CA"] },
            { type: "currency_code", operator: "in", currencies: ["usd"] },
            { type: "utm_param", param: "utm_source", operator: "equals", value: "meta" },
            {
              type: "group",
              match: "not",
              conditions: [
                {
                  type: "utm_param",
                  param: "utm_campaign",
                  operator: "contains",
                  value: "exclude",
                },
              ],
            },
          ],
          action: {
            type: "static_variants",
            variantIds: ["var-sibling-book-1"],
          },
        },
      ],
    };

    const result = evaluateRuleset(ruleset, makeBaseContext());
    expect(result.matchedRuleIds).toEqual(["r-meta-us-vip"]);
    expect(result.candidates.map((c) => c.variantId)).toEqual(["var-sibling-book-1"]);
  });

  it("propagates an unknown countryCode through groups with Kleene logic and fails closed", () => {
    type Cond = Ruleset["rules"][number]["conditions"][number];
    const leaf = (operator: "in" | "not_in"): Cond => ({
      type: "country_code",
      operator,
      countries: ["US"],
    });
    const not = (...conditions: Cond[]): Cond => ({ type: "group", match: "not", conditions });
    const all = (...conditions: Cond[]): Cond => ({ type: "group", match: "all", conditions });
    const any = (...conditions: Cond[]): Cond => ({ type: "group", match: "any", conditions });
    const subtotalAtLeast100: Cond = { type: "cart_subtotal", minCents: 100 };
    const subtotalBelow100: Cond = { type: "cart_subtotal", maxCents: 99 };
    const rule = (id: string, conditions: Cond[], match: "all" | "any" = "all") => ({
      id,
      match,
      conditions,
      action: { type: "static_variants" as const, variantIds: ["var-sibling-book-1"] },
    });
    const ruleset: Ruleset = {
      id: "rs-country-missing",
      name: "Country missing",
      version: 1,
      enabled: true,
      rules: [
        rule("in", [leaf("in")]),
        rule("not-in", [leaf("not_in")]),
        rule("not(in)", [not(leaf("in"))]),
        rule("not(not-in)", [not(leaf("not_in"))]),
        rule("not(not(in))", [not(not(leaf("in")))]),
        rule("all(not-in)", [all(leaf("not_in"))]),
        rule("any(not-in,in)", [any(leaf("not_in"), leaf("in"))]),
        rule("all(subtotal,not(in))", [all(subtotalAtLeast100, not(leaf("in")))]),
        rule("rule-any(not(in))", [not(leaf("in"))], "any"),
        rule("any(subtotal,in)", [any(subtotalAtLeast100, leaf("in"))]),
        rule("rule-any(subtotal,in)", [subtotalAtLeast100, leaf("in")], "any"),
        rule("not(all(subtotal<100,in))", [not(all(subtotalBelow100, leaf("in")))]),
      ],
    };
    const known = ["any(subtotal,in)", "rule-any(subtotal,in)", "not(all(subtotal<100,in))"];
    for (const countryCode of [undefined, ""]) {
      const result = evaluateRuleset(ruleset, makeBaseContext({ countryCode }));
      expect(result.matchedRuleIds, String(countryCode)).toEqual(known);
    }
    expect(evaluateRuleset(ruleset, makeBaseContext({ countryCode: "ca" })).matchedRuleIds).toEqual(
      [
        "not-in",
        "not(in)",
        "all(not-in)",
        "any(not-in,in)",
        "all(subtotal,not(in))",
        "rule-any(not(in))",
        ...known,
      ],
    );
    expect(evaluateRuleset(ruleset, makeBaseContext({ countryCode: "us" })).matchedRuleIds).toEqual(
      ["in", "not(not-in)", "not(not(in))", "any(not-in,in)", ...known],
    );
  });

  it("supports variant_upgrade actions (Softcover -> Hardcover)", () => {
    const ruleset: Ruleset = {
      id: "rs-upgrade",
      name: "Hardcover Upgrade",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-soft-to-hard",
          match: "all",
          conditions: [{ type: "cart_contains_tag", operator: "any", tags: ["softcover"] }],
          action: {
            type: "variant_upgrade",
            upgrades: [
              {
                fromVariantId: "var-book-soft-1",
                toVariantId: "var-book-hard-1",
                priceDeltaCents: 1000,
                label: "Upgrade to Hardcover",
              },
            ],
          },
        },
      ],
    };

    const result = evaluateRuleset(ruleset, makeBaseContext());
    expect(result.candidates).toEqual([
      {
        variantId: "var-book-hard-1",
        sourceRuleId: "r-soft-to-hard",
        actionType: "variant_upgrade",
        score: 1,
        customAttributes: [],
        upgradeFromVariantId: "var-book-soft-1",
        priceDeltaCents: 1000,
        badge: "Upgrade to Hardcover",
      },
    ]);
  });

  it("supports copurchase action ranked deterministically and excluding items already in cart", () => {
    const ruleset: Ruleset = {
      id: "rs-fbt",
      name: "Frequently Bought Together",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-copurchase",
          match: "all",
          conditions: [{ type: "cart_line_count", min: 1 }],
          action: {
            type: "copurchase",
            source: "cart_products",
            minConfidence: 0.25,
            limit: 3,
            excludeInCart: true,
          },
        },
      ],
    };

    const result = evaluateRuleset(ruleset, makeBaseContext());
    // var-plush-1 has higher confidence (0.55) but is ALREADY in cart -> excluded!
    // var-sibling-book-1 (confidence 0.44) outranks var-bookmark-1 (0.28).
    expect(result.candidates.map((c) => c.variantId)).toEqual([
      "var-sibling-book-1",
      "var-bookmark-1",
    ]);
  });

  it("supports collection_filter action excluding unavailable items and respecting deterministic sort", () => {
    const ruleset: Ruleset = {
      id: "rs-addons",
      name: "Add-ons by Price",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-addons-price",
          match: "all",
          conditions: [{ type: "cart_line_count", min: 1 }],
          action: {
            type: "collection_filter",
            collectionId: "col-addons",
            sortBy: "price_asc",
            limit: 5,
          },
        },
      ],
    };

    const result = evaluateRuleset(ruleset, makeBaseContext());
    // var-sold-out-1 is unavailable and excluded; var-gift-wrap ($5.99) < var-bookmark-1 ($8.00).
    expect(result.candidates.map((c) => c.variantId)).toEqual(["var-gift-wrap", "var-bookmark-1"]);
  });

  it("respects priority ordering, stopOnMatch, fallbackAction, deduplication, and maxResults", () => {
    const ruleset: Ruleset = {
      id: "rs-priority",
      name: "Priority & Fallback",
      version: 1,
      enabled: true,
      maxResults: 2,
      rules: [
        {
          id: "r-second",
          priority: 20,
          match: "all",
          conditions: [{ type: "cart_line_count", min: 1 }],
          action: { type: "static_variants", variantIds: ["var-bookmark-1"] },
        },
        {
          id: "r-first",
          priority: 5,
          match: "all",
          stopOnMatch: true,
          conditions: [{ type: "cart_line_count", min: 1 }],
          action: {
            type: "static_variants",
            variantIds: ["var-gift-wrap", "var-sibling-book-1", "var-gift-wrap"],
          },
        },
      ],
      fallbackAction: {
        type: "static_variants",
        variantIds: ["var-book-hard-1"],
      },
    };

    const res = evaluateRuleset(ruleset, makeBaseContext());
    expect(res.matchedRuleIds).toEqual(["r-first"]);
    expect(res.candidates.map((c) => c.variantId)).toEqual(["var-gift-wrap", "var-sibling-book-1"]);

    // When no rule matches, fallbackAction runs.
    const fallbackRuleset: Ruleset = {
      ...ruleset,
      rules: [
        {
          id: "r-never",
          match: "all",
          conditions: [{ type: "cart_subtotal", minCents: 999_999 }],
          action: { type: "static_variants", variantIds: ["var-gift-wrap"] },
        },
      ],
    };
    const fallbackRes = evaluateRuleset(fallbackRuleset, makeBaseContext());
    expect(fallbackRes.matchedRuleIds).toEqual([]);
    expect(fallbackRes.usedFallback).toBe(true);
    expect(fallbackRes.candidates.map((c) => c.variantId)).toEqual(["var-book-hard-1"]);
  });

  it("returns empty candidates when ruleset is disabled", () => {
    const ruleset: Ruleset = {
      id: "rs-off",
      name: "Disabled",
      version: 1,
      enabled: false,
      rules: [
        {
          id: "r-1",
          match: "all",
          conditions: [],
          action: { type: "static_variants", variantIds: ["var-gift-wrap"] },
        },
      ],
    };
    const res = evaluateRuleset(ruleset, makeBaseContext());
    expect(res.candidates).toEqual([]);
    expect(res.matchedRuleIds).toEqual([]);
  });

  it("rejects deeply nested condition groups exceeding max AST depth", () => {
    let deep: Ruleset["rules"][number]["conditions"][number] = {
      type: "cart_line_count",
      min: 1,
    };
    for (let i = 0; i < 8; i++) {
      deep = { type: "group", match: "all", conditions: [deep] };
    }
    const ruleset: Ruleset = {
      id: "rs-deep",
      name: "Too Deep",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-deep",
          match: "all",
          conditions: [deep],
          action: { type: "static_variants", variantIds: ["var-gift-wrap"] },
        },
      ],
    };
    const errors = validateRulesetAst(ruleset);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/depth/i);
  });

  it("evaluates a 100-rule ruleset in strictly under 15ms", () => {
    const rules: Ruleset["rules"] = Array.from({ length: 100 }, (_, i) => ({
      id: `rule-${i}`,
      priority: i,
      match: "all" as const,
      conditions: [
        { type: "cart_subtotal" as const, minCents: 1000 },
        { type: "country_code" as const, operator: "in" as const, countries: ["US", "CA"] },
        {
          type: "line_attribute" as const,
          key: "_gift_wrap",
          operator: "equals" as const,
          value: "true",
          scope: "no_line" as const,
        },
      ],
      action: {
        type: "static_variants" as const,
        variantIds: [`var-candidate-${i % 10}`],
      },
    }));

    const ruleset: Ruleset = {
      id: "rs-perf",
      name: "Perf Suite",
      version: 1,
      enabled: true,
      maxResults: 5,
      rules,
    };

    const ctx = makeBaseContext();
    // Warm up JIT once, then measure median across 5 runs to avoid single-sample GC/CPU spikes.
    evaluateRuleset(ruleset, ctx);
    const results = Array.from({ length: 5 }, () => evaluateRuleset(ruleset, ctx));
    const medianMs = results.map((r) => r.evaluationTimeMs).toSorted((a, b) => a - b)[2];
    expect(results[0]?.candidates.length).toBe(5);
    expect(medianMs ?? Number.POSITIVE_INFINITY).toBeLessThan(15);
  });

  it("evaluates multi-condition group match='not' with NOR semantics (excludes any matching child)", () => {
    const ruleset: Ruleset = {
      id: "rs-nor",
      name: "Exclude VIP or Employee",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-exclude",
          match: "all",
          conditions: [
            {
              type: "group",
              match: "not",
              conditions: [
                { type: "customer_tag", operator: "any", tags: ["vip"] },
                { type: "customer_tag", operator: "any", tags: ["employee"] },
              ],
            },
          ],
          action: { type: "static_variants", variantIds: ["var-gift-wrap"] },
        },
      ],
    };

    // Base customer has tag "vip" (not "employee") -> MUST be excluded by NOR!
    const excluded = evaluateRuleset(ruleset, makeBaseContext());
    expect(excluded.matchedRuleIds).toEqual([]);
    expect(excluded.candidates).toEqual([]);

    // Customer with neither tag -> MUST match.
    const included = evaluateRuleset(
      ruleset,
      makeBaseContext({ customer: { tags: ["retail"], isSubscriber: false, orderCount: 1 } }),
    );
    expect(included.matchedRuleIds).toEqual(["r-exclude"]);
  });

  it("uses AND semantics when variant_upgrade specifies both fromVariantId and fromProductTag", () => {
    const ruleset: Ruleset = {
      id: "rs-upgrade-and",
      name: "Exact Variant + Tag Upgrade",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-upgrade",
          match: "all",
          conditions: [{ type: "cart_contains_tag", operator: "any", tags: ["softcover"] }],
          action: {
            type: "variant_upgrade",
            upgrades: [
              {
                fromVariantId: "var-other-book-soft",
                fromProductTag: "softcover",
                toVariantId: "var-book-hard-1",
              },
            ],
          },
        },
      ],
    };

    // Cart has var-book-soft-1 with tag "softcover" — MUST NOT match fromVariantId="var-other-book-soft".
    const res = evaluateRuleset(ruleset, makeBaseContext());
    expect(res.candidates).toEqual([]);
  });

  it("sets usedFallback=false when fallback yields zero non-excluded candidates", () => {
    const ruleset: Ruleset = {
      id: "rs-fallback-empty",
      name: "Fallback Already In Cart",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "r-never",
          match: "all",
          conditions: [{ type: "cart_subtotal", minCents: 999_999 }],
          action: { type: "static_variants", variantIds: ["var-gift-wrap"] },
        },
      ],
      fallbackAction: {
        type: "static_variants",
        variantIds: ["var-plush-1"], // already in base cart
        excludeInCart: true,
      },
    };
    const res = evaluateRuleset(ruleset, makeBaseContext());
    expect(res.candidates).toEqual([]);
    expect(res.usedFallback).toBe(false);
  });
}
