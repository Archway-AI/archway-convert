import { expect, test } from "vitest";
import { sample } from "../src/sample";
import { previewCart } from "../src/app/rulesets/preview";
import { describeCondition } from "../src/app/rulesets/describe";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Rulesets from "../src/app/rulesets/page";

test("the sample binds all five surfaces and a shoppable page to its split test", () => {
  expect(new Set(sample.blocks.map((block) => block.surface))).toEqual(
    new Set(["checkout", "thank_you", "order_status", "cart", "post_purchase"]),
  );
  expect(sample.landingPages[0]?.offerBindings.length).toBeGreaterThan(0);
  expect(
    sample.experiments.find(
      (experiment) => experiment.key === sample.landingPages[0]?.experimentKey,
    ),
  ).toMatchObject({
    surface: "landing_page",
    status: "running",
  });
});

test("quantity changes which offer wins and country changes eligibility", () => {
  const ruleset = sample.rulesets.find((item) => item.id === "pairings")!;
  expect(previewCart(ruleset, 1, "US").candidates.map((offer) => offer.variantId)).toEqual([
    "coaster-set",
  ]);
  expect(previewCart(ruleset, 2, "US").candidates.map((offer) => offer.variantId)).toEqual([
    "linen-towel",
  ]);
  expect(previewCart(ruleset, 2, "CA").candidates).toEqual([]);
});

test("the inspector shows priority, conditions and the live winning offer", () => {
  const markup = renderToStaticMarkup(createElement(Rulesets));
  expect(markup).toContain("Priority 1");
  expect(markup).toContain("IF subtotal ≥ $50.00 and country is US");
  expect(markup).toContain("Disabled");
  expect(markup).toContain("Offer preview");
  expect(markup).toContain("linen-towel");
});

test("common rule conditions read as sentences, never raw JSON", () => {
  for (const [condition, expected] of [
    [{ type: "cart_subtotal", minCents: 2500, maxCents: 10000 }, "subtotal $25.00 to $100.00"],
    [{ type: "cart_subtotal", maxCents: 10000 }, "subtotal ≤ $100.00"],
    [
      { type: "country_code", operator: "not_in", countries: ["CA", "MX"] },
      "country is not CA or MX",
    ],
    [{ type: "currency_code", operator: "in", currencies: ["USD"] }, "currency is USD"],
    [
      { type: "cart_contains_variant", operator: "any", variantIds: ["a", "b"] },
      "cart has any of variant a, b",
    ],
    [{ type: "cart_contains_tag", operator: "none", tags: ["gift"] }, "cart has none of tag gift"],
    [{ type: "cart_line_count", min: 2 }, "cart lines ≥ 2"],
    [{ type: "customer_order_count", min: 1, max: 3 }, "customer orders 1 to 3"],
    [{ type: "customer_subscriber", isSubscriber: false }, "customer is not a subscriber"],
    [{ type: "customer_tag", operator: "all", tags: ["vip"] }, "customer has all of tag vip"],
    [
      { type: "utm_param", param: "utm_source", operator: "equals", value: "news" },
      "utm_source equals news",
    ],
    [{ type: "utm_param", param: "utm_source", operator: "exists" }, "utm_source exists"],
    [
      { type: "line_attribute", key: "gift", operator: "in", values: ["y", "n"] },
      "line attribute gift in y, n",
    ],
    [
      {
        type: "group",
        match: "any",
        conditions: [
          { type: "country_code", operator: "in", countries: ["US"] },
          { type: "cart_line_count", max: 4 },
        ],
      },
      "(country is US or cart lines ≤ 4)",
    ],
    [
      {
        type: "group",
        match: "not",
        conditions: [{ type: "customer_subscriber", isSubscriber: true }],
      },
      "not (customer is a subscriber)",
    ],
  ] as const) {
    expect(describeCondition(condition)).toBe(expected);
  }
});
