import { expect, test } from "vitest";
import { sample } from "../src/sample";
import { previewCart } from "../src/app/rulesets/preview";
import { describeCondition } from "../src/app/rulesets/describe";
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

test("the inspector shows priority, conditions and the live winning offer", async () => {
  const markup = renderToStaticMarkup(
    await Rulesets({ searchParams: Promise.resolve({ check: "1" }) }),
  );
  expect(markup).toContain("Priority 1");
  expect(markup).toContain(
    "subtotal is at least $50.00 and country is US</span>, recommend <span>a selected product (name unavailable)</span>",
  );
  expect(markup).toContain("Off");
  expect(markup).toContain("Offer preview");
  expect(markup).toContain("linen-towel");
});

test("common rule conditions read as sentences, never raw JSON", () => {
  for (const [condition, expected] of [
    [{ type: "cart_subtotal", minCents: 2500, maxCents: 10000 }, "subtotal is $25.00 to $100.00"],
    [{ type: "cart_subtotal", maxCents: 10000 }, "subtotal is at most $100.00"],
    [
      { type: "country_code", operator: "not_in", countries: ["CA", "MX"] },
      "country is not CA or MX",
    ],
    [{ type: "currency_code", operator: "in", currencies: ["USD"] }, "currency is USD"],
    [
      { type: "cart_contains_variant", operator: "any", variantIds: ["a", "b"] },
      "cart includes variants a or b",
    ],
    [
      { type: "cart_contains_product", operator: "all", productIds: ["a", "b"] },
      "cart includes all products a and b",
    ],
    [
      { type: "cart_contains_product", operator: "all", productIds: ["a", "b", "c"] },
      "cart includes all products a, b and c",
    ],
    [
      { type: "cart_contains_product", operator: "all", productIds: ["a"] },
      "cart includes product a",
    ],
    [
      { type: "cart_contains_product", operator: "any", productIds: ["a", "b"] },
      "cart includes products a or b",
    ],
    [
      { type: "cart_contains_tag", operator: "all", tags: ["gift", "sale"] },
      "cart has all tags gift and sale",
    ],
    [
      { type: "cart_contains_tag", operator: "none", tags: ["gift"] },
      "cart does not have tag gift",
    ],
    [
      { type: "customer_tag", operator: "none", tags: ["vip", "staff"] },
      "customer does not have tags vip or staff",
    ],
    [{ type: "cart_line_count", min: 1 }, "cart has at least 1 line"],
    [{ type: "cart_line_count", min: 2, mode: "total_quantity" }, "cart has at least 2 items"],
    [{ type: "date_window", afterIso: "2026-12-01" }, "date is after 2026-12-01"],
    [{ type: "discount_code", operator: "not_exists" }, "discount code does not exist"],
    [{ type: "cart_line_count", min: 2 }, "cart has at least 2 lines"],
    [{ type: "customer_order_count", min: 1, max: 3 }, "customer has 1 to 3 orders"],
    [{ type: "customer_subscriber", isSubscriber: false }, "customer is not a subscriber"],
    [{ type: "customer_tag", operator: "all", tags: ["vip"] }, "customer has tag vip"],
    [
      { type: "utm_param", param: "utm_source", operator: "equals", value: "news" },
      "utm_source equals news",
    ],
    [{ type: "utm_param", param: "utm_source", operator: "exists" }, "utm_source exists"],
    [
      { type: "line_attribute", key: "gift", operator: "in", values: ["y", "n"] },
      "line attribute gift is one of y, n",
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
      "(country is US or cart has at most 4 lines)",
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
