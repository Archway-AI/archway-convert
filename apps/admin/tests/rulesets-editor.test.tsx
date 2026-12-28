// @vitest-environment happy-dom
import "./form-controls";
import { stagedChanges } from "../src/app/draft-bar";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup as render } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConvertProfile, RulesetSchema } from "@archwayai/convert-config/schema";
import { evaluateRuleset } from "@archwayai/convert-rules-engine";
import { traceRuleset } from "@archwayai/convert-rules-engine/trace";
import type {
  Condition,
  EvaluationContext,
  Rule,
  RuleAction,
  Ruleset,
} from "@archwayai/convert-rules-engine/types";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
const headerMock = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: headerMock }));
vi.mock("next/navigation", () => ({ usePathname: () => "/rulesets", useRouter: () => router }));
// The config package loads the database migrator, which cannot start in a browser environment.
vi.mock("../../../packages/db/dist/migrate.js", () => ({}));

import Editor from "../src/app/config/editor";
import type { Json } from "../src/app/config/promo-builder";
import {
  addRule,
  buildRulesetEntry,
  buildRulesetPreview,
  changeRule,
  conditionTypes,
  duplicateRuleset,
  hiddenSettings,
  moveRule,
  newAction,
  newCondition,
  rulesetAdvancedSettings,
  newRuleset,
  rulesetFormFromEntry,
  withConditionType,
  type ActionForm,
  type ConditionRow,
  type RulesetForm,
} from "../src/app/config/ruleset-builder";
import {
  pinnedCurrency,
  resolveRulesetCurrency,
  ruleCurrency,
} from "../src/app/config/ruleset-currency";
import {
  applyStagedDraft,
  createDomainEdit,
  createEdit,
  draftStorageKey,
  findBlock,
  findExperiment,
  findLandingPage,
  findPromo,
  findRuleset,
  findSurvey,
  parseDraft,
  readStoredDraft,
  reconcileDraftWithBaseline,
  revertStagedDraft,
  stageDomainEdit,
  stagedDomainEdits,
  withoutPublished,
  type DraftDomain,
  type WorkspaceDraft,
} from "../src/app/draft-store";
import { describeAction, describeCondition, describeRule } from "../src/app/rulesets/describe";
import Rulesets from "../src/app/rulesets/page";
import { RulesetPreview } from "../src/app/rulesets/ruleset-preview";
import { RulesetsWorkspace } from "../src/app/rulesets/rulesets-workspace";
import Sandbox from "../src/app/rulesets/sandbox";
import { ConvertShell } from "../src/app/shell";
import { review } from "../src/plan";
import { sample } from "../src/sample";

const D1 = "1".repeat(64);
const D2 = "2".repeat(64);
const D3 = "3".repeat(64);
const STORE = "2addbd77-1599-4bd3-953b-24a2e136b818";
const SCOPE = `live:${STORE}`;

const guided: readonly Json[] = [
  { type: "cart_subtotal", minCents: 5000, maxCents: 7037 },
  { type: "country_code", operator: "in", countries: ["US", "CA"] },
  { type: "cart_contains_product", operator: "any", productIds: ["mug"] },
  { type: "cart_contains_variant", operator: "all", variantIds: ["stoneware-mug", "teapot"] },
  { type: "cart_contains_collection", operator: "none", collectionIds: ["sale"] },
  { type: "cart_contains_tag", operator: "any", tags: ["gift"] },
  { type: "cart_line_count", mode: "total_quantity", min: 2, max: 9 },
  { type: "customer_tag", operator: "any", tags: ["vip"] },
  { type: "customer_subscriber", isSubscriber: false },
  { type: "customer_order_count", min: 1 },
];
const nested: Json = {
  type: "group",
  match: "any",
  conditions: [
    { type: "customer_tag", operator: "any", tags: ["trade"] },
    { type: "customer_total_spent", minCents: 100000 },
  ],
};
const staticAction: Json = {
  type: "static_variants",
  variantIds: ["linen-towel"],
  excludeInCart: false,
  copyOverride: { heading: "A finishing touch" },
  customAttributes: [{ key: "Gift", value: "Yes" }],
};
const rule = (id: string, over: Json = {}): Json => ({
  id,
  match: "all",
  conditions: [],
  action: { type: "static_variants", variantIds: [id] },
  ...over,
});
const ruleset = (rules: readonly Json[], over: Json = {}): Json => ({
  id: "test",
  name: "Test rules",
  version: 3,
  enabled: true,
  rules,
  ...over,
});
const everything = ruleset(
  [
    rule("all", { name: "Everything", priority: 5, conditions: guided, action: staticAction }),
    rule("nested", { priority: 6, conditions: [nested], stopOnMatch: true }),
  ],
  { fallbackAction: { type: "static_variants", variantIds: ["gift-card"] } },
);

const formOf = (entry: Json, currency: string | null = "USD") =>
  rulesetFormFromEntry(entry, currency);
const buildFrom = (entry: Json, change: Partial<RulesetForm> = {}) =>
  buildRulesetEntry(entry, { ...formOf(entry), ...change });
function built(entry: Json, change: Partial<RulesetForm> = {}): Json {
  const result = buildFrom(entry, change);
  if (!result.ok) throw new Error(result.message);
  expect(RulesetSchema.safeParse(result.entry).error).toBeUndefined();
  return result.entry;
}
const refusal = (entry: Json, change: Partial<RulesetForm>) => {
  const result = buildFrom(entry, change);
  return result.ok ? "accepted" : result.message;
};
const rulesOf = (entry: Json) => entry["rules"] as Json[];
/** Saves the only rule of a ruleset after changing its first condition or its action. */
const withCondition = (raw: Json, change: Partial<ConditionRow>) => {
  const entry = ruleset([rule("one", { conditions: [raw] })]);
  const [row] = formOf(entry).rules;
  return buildFrom(entry, {
    rules: [{ ...row!, conditions: [{ ...row!.conditions[0]!, ...change }] }],
  });
};
const conditionAfter = (raw: Json, change: Partial<ConditionRow>) => {
  const result = withCondition(raw, change);
  return result.ok ? (rulesOf(result.entry)[0]!["conditions"] as Json[])[0] : result.message;
};
const actionAfter = (action: Json, change: Partial<ActionForm>) => {
  const entry = ruleset([rule("one", { action })]);
  const [row] = formOf(entry).rules;
  const result = buildFrom(entry, { rules: [{ ...row!, action: { ...row!.action, ...change } }] });
  return result.ok ? rulesOf(result.entry)[0]!["action"] : result.message;
};

const context: EvaluationContext = {
  nowIso: "2026-01-01T00:00:00.000Z",
  countryCode: "US",
  cart: {
    currencyCode: "USD",
    subtotalCents: 6000,
    lines: [
      {
        lineId: "1",
        productId: "mug",
        variantId: "stoneware-mug",
        quantity: 1,
        unitPriceCents: 6000,
      },
    ],
  },
};
const runs = (entry: Json) =>
  evaluateRuleset(RulesetSchema.parse(entry) as Ruleset, context).matchedRuleIds;

describe("ruleset entries", () => {
  it("opens and saves without inventing a change", () => {
    const bare = ruleset([rule("bare")]);
    delete bare["enabled"];
    delete bare["version"];
    for (const entry of [everything, bare, ...(sample.rulesets as unknown as Json[])]) {
      const before = structuredClone(entry);
      expect(built(entry)).toEqual(before);
      expect(entry).toEqual(before);
    }
  });

  it.each(guided.map((raw) => [String(raw["type"]), raw] as const))(
    "edits a %s condition",
    (type, raw) => {
      expect(conditionTypes.map(([known]) => known)).toContain(type);
      expect(conditionAfter(raw, {})).toEqual(raw);
      const [change, expected] = {
        cart_subtotal: [
          { minAmount: "70368744177664.01", maxAmount: "" },
          { minCents: 7036874417766401 },
        ],
        country_code: [
          { operator: "not_in", countries: "gb, fr" },
          { operator: "not_in", countries: ["GB", "FR"] },
        ],
        cart_contains_product: [{ values: "a, b" }, { productIds: ["a", "b"] }],
        cart_contains_variant: [{ operator: "none" }, { operator: "none" }],
        cart_contains_collection: [{ values: "new" }, { collectionIds: ["new"] }],
        cart_contains_tag: [{ values: "home" }, { tags: ["home"] }],
        cart_line_count: [
          { mode: "distinct_lines", max: "3" },
          { mode: "distinct_lines", max: 3 },
        ],
        customer_tag: [{ values: "vip, trade" }, { tags: ["vip", "trade"] }],
        customer_subscriber: [{ isSubscriber: "true" }, { isSubscriber: true }],
        customer_order_count: [{ min: "", max: "4" }, { max: 4 }],
      }[type] as [Partial<ConditionRow>, Json];
      const kept = type === "cart_subtotal" || type === "customer_order_count" ? { type } : raw;
      expect(conditionAfter(raw, change)).toEqual({ ...kept, ...expected });
    },
  );

  it("keeps the exact cents of a large amount", () => {
    const raw = { type: "cart_subtotal", minCents: 7036874417766401 };
    expect(formOf(ruleset([rule("a", { conditions: [raw] })])).rules[0]).toMatchObject({
      conditions: [{ minAmount: "70368744177664.01" }],
    });
    expect(conditionAfter(raw, { maxAmount: "80000000000000" })).toEqual({
      ...raw,
      maxCents: 8000000000000000,
    });
  });

  it.each<[Json, Partial<ConditionRow>, string]>([
    [guided[0]!, { minAmount: "", maxAmount: "" }, "Enter a minimum, a maximum or both."],
    [guided[0]!, { minAmount: "90" }, "Keep the minimum at or below the maximum."],
    [
      guided[0]!,
      { minAmount: "1.234" },
      "Enter each subtotal as an amount of 0 or more with up to 2 decimals.",
    ],
    [guided[1]!, { countries: "USA" }, "Use 2-letter country codes"],
    [guided[2]!, { values: " , " }, "Enter at least one product ID."],
    [guided[6]!, { min: "1.5" }, "Enter minimums and maximums as whole numbers"],
  ])("refuses an unusable condition: %j %j", (raw, change, message) => {
    expect(conditionAfter(raw, change)).toContain("Rule 1: Condition 1: " + message);
  });

  it("switches a condition type without mixing in settings of the old one", () => {
    const row = withConditionType({ ...newCondition, minAmount: "5" }, "country_code");
    expect(row.operator).toBe("in");
    expect(withConditionType(row, "customer_tag").operator).toBe("any");
    expect(
      conditionAfter(guided[0]!, {
        ...withConditionType(newCondition, "customer_tag"),
        values: "a",
      }),
    ).toEqual({ type: "customer_tag", operator: "any", tags: ["a"] });
  });

  it("preserves advanced conditions and values that commas would split", () => {
    const commas = { type: "customer_tag", operator: "any", tags: ["a,b", " c "] };
    const entry = ruleset([rule("one", { conditions: [nested, commas, guided[1]!] })]);
    const { rules } = formOf(entry);
    expect(rules[0]!.conditions.map(({ type }) => type)).toEqual([
      "advanced",
      "advanced",
      "country_code",
    ]);
    const saved = built(entry, { rules: [{ ...rules[0]!, name: "Renamed" }] });
    expect(rulesOf(saved)[0]).toEqual({ ...rulesOf(entry)[0], name: "Renamed" });
    const action = {
      type: "static_variants",
      variantIds: ["a,b"],
      copyOverride: { heading: "Hi" },
    };
    expect(actionAfter(action, { variantIds: "x", badge: "New" })).toEqual({
      ...action,
      badge: "New",
    });
  });

  it("builds the four guided actions and keeps settings it does not show", () => {
    expect(actionAfter(staticAction, { variantIds: "a, b", discountPercent: "12.5" })).toEqual({
      ...staticAction,
      variantIds: ["a", "b"],
      discountPercent: 12.5,
    });
    const filter = {
      type: "collection_filter",
      collectionId: "sale",
      minPriceCents: 100,
      maxPriceCents: 900,
      includeUnavailable: true,
    };
    expect(actionAfter(filter, { sortBy: "price_asc", limit: "4" })).toEqual({
      ...filter,
      sortBy: "price_asc",
      limit: 4,
    });
    expect(
      actionAfter(
        { type: "copurchase" },
        { source: "highest_value_item", minConfidence: "40", minSupport: "3" },
      ),
    ).toEqual({
      type: "copurchase",
      source: "highest_value_item",
      minConfidence: 0.4,
      minSupport: 0.03,
    });
    expect(hiddenSettings(staticAction)).toEqual([
      "action copy overrides",
      "custom line attributes",
    ]);
    expect(actionAfter(staticAction, { type: "no_products" })).toEqual({ type: "no_products" });
    expect(actionAfter(filter, { limit: "25" })).toContain("maximum products");
  });

  it.each<[string, Json]>([
    [
      "metafield_references",
      {
        type: "metafield_references",
        namespace: "custom",
        key: "pairs",
        referenceType: "product",
        limit: 3,
      },
    ],
    [
      "variant_upgrade",
      {
        type: "variant_upgrade",
        upgrades: [{ fromVariantId: "a", toVariantId: "b", priceDeltaCents: 500 }],
      },
    ],
  ])("keeps a %s action until another type is chosen", (_type, action) => {
    expect(actionAfter(action, {})).toEqual(action);
    expect(actionAfter(action, { ...newAction, type: "no_products" })).toEqual({
      type: "no_products",
    });
  });

  it("really changes the order rules run in", () => {
    const entry = ruleset([rule("b", { priority: 2 }), rule("a", { priority: 1 }), rule("c")]);
    expect(runs(entry)).toEqual(["c", "a", "b"]);
    const { rules } = formOf(entry);
    expect(rules.map(({ id }) => id)).toEqual(["c", "a", "b"]);
    const up = built(entry, { rules: moveRule(rules, 2, "up") });
    expect(runs(up)).toEqual(["c", "b", "a"]);
    const down = built(entry, { rules: moveRule(rules, 0, "down") });
    expect(runs(down)).toEqual(["a", "c", "b"]);
    // Moving back and forth ends on the order it started from.
    const back = built(entry, { rules: moveRule(moveRule(rules, 1, "down"), 2, "up") });
    expect(runs(back)).toEqual(runs(entry));
    // Equal priorities cannot be swapped, so every rule gets its own.
    const tied = ruleset([rule("x"), rule("y"), rule("z")]);
    const moved = built(tied, { rules: moveRule(formOf(tied).rules, 2, "up") });
    expect(runs(moved)).toEqual(["x", "z", "y"]);
    expect(moveRule(rules, 0, "up")).toBe(rules);
  });

  it("gives new rules a free ID and refuses one used twice", () => {
    const entry = ruleset([rule("one"), rule("rule-2")]);
    const [one] = formOf(entry).rules;
    const [, added] = addRule([one!], "USD");
    const fresh = { ...added!, conditions: [], action: { ...newAction, variantIds: "a" } };
    // rule-2 was removed, but reports still know it.
    expect(rulesOf(built(entry, { rules: [one!, fresh] }))[1]!["id"]).toBe("rule-2-2");
    expect(
      rulesOf(built(entry, { rules: [one!, { ...fresh, name: "Spring Sale!" }] }))[1]!["id"],
    ).toBe("spring-sale");
    expect(refusal(entry, { rules: [one!, { ...fresh, id: "one" }] })).toBe(
      "Rule 2: Rule ID one is used twice. Give each rule its own ID.",
    );
    expect(refusal(entry, { rules: [one!, { ...fresh, id: "Not OK" }] })).toContain("Rule 2: ");
    // Typing the ID of the removed rule is refused too, wherever it was saved.
    const reused =
      "Rule 2: Rule ID rule-2 was already used by a saved rule. Choose another ID so reporting history stays separate.";
    const rules = [one!, { ...fresh, id: " rule-2 " }];
    expect(refusal(entry, { rules })).toBe(reused);
    const drafted = ruleset([rule("one")]);
    const later = buildRulesetEntry(drafted, { ...formOf(drafted), rules }, entry);
    expect(later).toMatchObject({ ok: false, message: reused });
    expect(refusal(entry, {})).toBe("accepted");
  });

  it("refuses rules that cannot be published", () => {
    let deep: Json = { type: "customer_subscriber", isSubscriber: true };
    for (let i = 0; i < 40; i++) deep = { type: "group", match: "all", conditions: [deep] };
    const entry = ruleset([rule("deep", { conditions: [deep] })]);
    expect(RulesetSchema.safeParse(entry).success).toBe(false);
    expect(refusal(entry, {})).toContain("These rules cannot be published.");
    expect(refusal(everything, { key: "Bad ID" })).toContain("Use an ID of lowercase letters");
    expect(refusal(everything, { name: "" })).not.toBe("accepted");
    expect(refusal(everything, { maxResults: "25" })).not.toBe("accepted");
  });

  it("previews finished rules while another is half typed", () => {
    const form = {
      ...formOf(everything),
      name: "",
      rules: addRule(formOf(everything).rules, "USD"),
    };
    expect(buildRulesetEntry(everything, form).ok).toBe(false);
    const preview = buildRulesetPreview(everything, form);
    expect(preview.ok && rulesOf(preview.entry).map(({ id }) => id)).toEqual(["all", "nested"]);
  });

  it("duplicates into a disabled ruleset with its own ID", () => {
    expect(duplicateRuleset(everything, ["test", "test-copy"])).toEqual({
      ...everything,
      id: "test-copy-2",
      name: "Test rules (copy)",
      enabled: false,
    });
    const long = duplicateRuleset(
      { ...everything, id: "a".repeat(128), name: "n".repeat(120) },
      [],
    );
    expect(RulesetSchema.safeParse(long).success).toBe(true);
  });

  it("names the settings it keeps but does not show", () => {
    expect(rulesetAdvancedSettings(everything)).toEqual([
      "fallback offer",
      "action copy overrides for rule all",
      "custom line attributes for rule all",
      "advanced conditions for rule nested",
    ]);
    expect(rulesetAdvancedSettings(ruleset([rule("plain")]))).toEqual([]);
  });

  it("describes every setting of a rule in words", () => {
    const text = describeRule(rulesOf(everything)[0] as unknown as Rule);
    expect(text).toContain("Everything (all): when subtotal is");
    expect(text).toContain("recommend linen-towel (leave out items in the cart off, copy");
    expect(text).toContain("priority 5");
    expect(text).not.toMatch(/[{}[\]"]/);
  });
});

/** The sample store, with a currency spelled out the way a live store has it. */
const storeIn = (...codes: string[]) => {
  const result = parseConvertProfile({
    ...sample,
    blocks: [
      ...sample.blocks,
      ...codes.map((currencyCode, index) => ({
        key: `bar-${index}`,
        blockType: "smart_cart_progress_bar",
        surface: "cart",
        slot: "before_total",
        currencyCode,
        tiers: [{ thresholdCents: 5000, rewardType: "free_shipping", label: "Free shipping" }],
      })),
    ],
  });
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result.value;
};
const pinTo = (...currencies: string[]): Json => ({
  type: "currency_code",
  operator: "in",
  currencies,
});
const groupOf = (match: "all" | "any" | "not", ...conditions: Json[]): Json => ({
  type: "group",
  match,
  conditions,
});
/** A JPY limit inside this many groups. */
const nest = (levels: number) =>
  Array.from({ length: levels }).reduce<Json>((inner) => groupOf("all", inner), pinTo("JPY"));
const subtotalOf = (minCents: number): Json => ({ type: "cart_subtotal", minCents });
/** A store in one currency with a ruleset `test` that asks for a subtotal. */
const storeWithTest = (code: string, minCents: number): Json => ({
  ...(storeIn(code) as Json),
  rulesets: [...sample.rulesets, ruleset([rule("one", { conditions: [subtotalOf(minCents)] })])],
});

const pricedIn = (currencyCode?: string): Json => ({ key: "b", currencyCode });

describe("ruleset currency", () => {
  it.each<[string, Json | undefined, Json | undefined, boolean, string | null]>([
    ["one explicit code", { blocks: [pricedIn("JPY")] }, undefined, false, "JPY"],
    [
      "an unrelated promo bar without a code",
      { blocks: [pricedIn("JPY")], promoPlacements: [{ kind: "promo_bar" }] },
      undefined,
      false,
      "JPY",
    ],
    [
      "several codes",
      { blocks: [pricedIn("USD")], promoPlacements: [pricedIn("EUR")] },
      undefined,
      true,
      null,
    ],
    [
      "a known and an unknown code",
      { blocks: [pricedIn("USD"), pricedIn("QQQ")] },
      undefined,
      false,
      null,
    ],
    ["only an unknown code in the sample", { blocks: [pricedIn("QQQ")] }, undefined, true, null],
    ["an unknown code", { blocks: [pricedIn("QQQ")] }, undefined, false, null],
    ["no code in a live store", { blocks: [pricedIn()] }, undefined, false, null],
    ["no code in the sample", undefined, undefined, true, "USD"],
    [
      "a rule for one currency",
      { blocks: [pricedIn("USD")] },
      { match: "all", conditions: [pinTo("KWD")] },
      false,
      "KWD",
    ],
    [
      "a rule for two currencies",
      { blocks: [pricedIn("USD")] },
      { conditions: [{ ...pinTo("KWD"), currencies: ["KWD", "JPY"] }] },
      false,
      null,
    ],
    [
      "a rule for an unknown currency",
      { blocks: [pricedIn("USD")] },
      { match: "all", conditions: [pinTo("QQQ")] },
      false,
      null,
    ],
    [
      "a rule for a known and an unknown currency",
      { blocks: [pricedIn("USD")] },
      { match: "all", conditions: [pinTo("USD", "QQQ")] },
      false,
      null,
    ],
    [
      "a rule whose conditions share one currency",
      { blocks: [pricedIn("USD")] },
      { match: "all", conditions: [pinTo("KWD", "JPY"), pinTo("JPY", "EUR")] },
      false,
      "JPY",
    ],
    [
      "a rule whose conditions share no currency",
      { blocks: [pricedIn("USD")] },
      { match: "all", conditions: [pinTo("KWD"), pinTo("JPY")] },
      false,
      null,
    ],
    [
      "a rule for every other currency",
      { blocks: [pricedIn("USD")] },
      { conditions: [{ ...pinTo("KWD"), operator: "not_in" }] },
      false,
      "USD",
    ],
    [
      "a rule that also matches other currencies",
      { blocks: [pricedIn("USD")] },
      { match: "any", conditions: [subtotalOf(5000), pinTo("JPY")] },
      false,
      "USD",
    ],
  ])("resolves %s", (_name, store, from, isSample, expected) => {
    expect(resolveRulesetCurrency(store, from, isSample)).toBe(expected);
  });

  const inUs: Json = { type: "country_code", operator: "in", countries: ["US"] };
  it.each<[string, Json, string | null | undefined]>([
    ["all of an unknown code", groupOf("all", pinTo("QQQ")), null],
    ["all of one code and a country", groupOf("all", inUs, pinTo("CHF")), "CHF"],
    ["all of two codes", groupOf("all", pinTo("JPY"), pinTo("CHF")), null],
    ["any of the same code", groupOf("any", pinTo("JPY"), pinTo("JPY")), "JPY"],
    ["any of a known and an unknown code", groupOf("any", pinTo("JPY"), pinTo("QQQ")), null],
    ["any of a code and a country", groupOf("any", pinTo("JPY"), inUs), undefined],
    ["any of nothing", groupOf("any"), undefined],
    ["not an unknown code", groupOf("not", pinTo("QQQ")), undefined],
    ["a group within a group", groupOf("all", groupOf("any", pinTo("JPY"))), "JPY"],
  ])("limits a rule to the currency of a group: %s", (_name, group, pin) => {
    const nestedRule = { match: "all", conditions: [subtotalOf(5000), group] };
    expect(pinnedCurrency(nestedRule)).toBe(pin);
    expect(ruleCurrency(nestedRule, "USD")).toBe(pin === undefined ? "USD" : pin);
  });

  it("combines the conditions of a rule like those of a group", () => {
    const pins = [groupOf("all", pinTo("JPY", "CHF")), pinTo("CHF")];
    expect(pinnedCurrency({ conditions: pins })).toBe("CHF");
    expect(pinnedCurrency({ match: "any", conditions: pins })).toBeNull();
    expect(pinnedCurrency({ match: "any", conditions: [pinTo("JPY"), pinTo("JPY")] })).toBe("JPY");
    expect(pinnedCurrency({ match: "all", conditions: [] })).toBeUndefined();
  });

  it("stops looking for currencies in groups nested too deep", () => {
    expect(pinnedCurrency({ conditions: [nest(63)] })).toBe("JPY");
    expect(pinnedCurrency({ conditions: [nest(64)] })).toBeUndefined();
  });

  it.each<[string | null, string, number, string, string]>([
    ["USD", "50.00", 5000, "1.005", "$50.00"],
    ["JPY", "5000", 5000, "50.5", "\u00a55,000"],
    ["KWD", "12.500", 12500, "1.2345", "KWD\u00a012.500"],
    [null, "5000", 5000, "50.00", "5,000 minor units"],
  ])("saves, reopens and describes a subtotal in %s", (currency, typed, minCents, bad, words) => {
    const blank = ruleset([rule("one", { conditions: [subtotalOf(1)] })]);
    const save = (minAmount: string) => {
      const form = formOf(blank, currency);
      const [row] = form.rules;
      const conditions = [{ ...row!.conditions[0]!, minAmount }];
      return buildRulesetEntry(blank, { ...form, rules: [{ ...row!, conditions }] });
    };
    const saved = save(typed);
    if (!saved.ok) throw new Error(saved.message);
    const [condition] = rulesOf(saved.entry)[0]!["conditions"] as Json[];
    expect(condition).toEqual(subtotalOf(minCents));
    expect(formOf(saved.entry, currency).rules[0]!.conditions[0]!.minAmount).toBe(typed);
    expect(describeCondition(condition as unknown as Condition, currency)).toBe(
      `subtotal is at least ${words}`,
    );
    expect(save(bad)).toMatchObject({ ok: false });

    const matches = (subtotalCents: number) =>
      evaluateRuleset(RulesetSchema.parse(saved.entry) as Ruleset, {
        ...context,
        cart: { ...context.cart, currencyCode: currency ?? "XXX", subtotalCents },
      }).matchedRuleIds.length;
    expect([matches(minCents - 1), matches(minCents)]).toEqual([0, 1]);
  });

  it("starts a new ruleset at the same minor units in every currency", () => {
    const starts = ["USD", "JPY", "KWD", null].map(
      (code) => newRuleset(code).rules[0]!.conditions[0]!.minAmount,
    );
    expect(starts).toEqual(["50.00", "5000", "5.000", "5000"]);
  });

  it("keeps the saved amount when a rule stops being limited to one currency", () => {
    const entry = ruleset([rule("yen", { conditions: [subtotalOf(5000), pinTo("JPY")] })]);
    const [row] = formOf(entry).rules;
    expect(row).toMatchObject({ currency: "JPY", conditions: [{ minAmount: "5000" }, {}] });
    const freed = changeRule(row!, { conditions: row!.conditions.slice(0, 1) }, "USD");
    expect(freed).toMatchObject({ currency: "USD", conditions: [{ minAmount: "50.00" }] });
    expect(rulesOf(built(entry, { rules: [freed] }))[0]!["conditions"]).toEqual([subtotalOf(5000)]);
  });

  it("moves amounts to minor units and back with an unknown currency", () => {
    const conditions = [subtotalOf(5000), pinTo("QQQ")];
    const [row] = formOf(ruleset([rule("one", { conditions })])).rules;
    expect(row).toMatchObject({ currency: null, conditions: [{ minAmount: "5000" }, {}] });
    const any = changeRule(row!, { match: "any" }, "USD");
    expect(any).toMatchObject({ currency: "USD", conditions: [{ minAmount: "50.00" }, {}] });
    expect(changeRule(any, { match: "all" }, "USD")).toEqual(row);
  });

  it("describes amounts of an action in the same currency", () => {
    const action = {
      type: "collection_filter",
      collectionId: "sale",
      minPriceCents: 5000,
    } as RuleAction;
    expect(describeAction(action, "JPY")).toContain("minimum price \u00a55,000");
    expect(describeAction(action, null)).toContain("minimum price 5,000 minor units");
  });
});

describe("rule descriptions", () => {
  it("reads a not group as none of its conditions", () => {
    const group = {
      type: "group",
      match: "not",
      conditions: [
        { type: "country_code", operator: "in", countries: ["US"] },
        { type: "customer_tag", operator: "any", tags: ["vip"] },
      ],
    } as Condition;
    expect(describeCondition(group)).toBe("not (country is US or customer has tag vip)");
    const entry = ruleset([rule("neither", { conditions: [group as unknown as Json] })]);
    const status = (countryCode: string) =>
      traceRuleset(RulesetSchema.parse(entry) as Ruleset, { ...context, countryCode }).rules[0]!
        .status;
    expect([status("US"), status("CA")]).toEqual(["not_matched", "matched"]);
  });

  it("names line attribute choices in words", () => {
    const text = describeAction({
      type: "static_variants",
      variantIds: ["a"],
      attributeBinding: {
        mode: "inherit_from_cart",
        requiredKeys: ["Engraving"],
        sourceStrategy: "primary_line",
      },
    } as RuleAction);
    expect(text).toContain("inherit from cart");
    expect(text).toContain("taken from primary line");
    expect(text).not.toContain("_");
  });
});

const parsed = parseConvertProfile(sample);
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
const profile = storeIn("USD");
const unpriced = parsed.value;
const base = { version: 7, digest: D1, profile: profile as Json };
const pairings = findRuleset(base.profile, "pairings")!;
const pairingsIn = (code: string): Json => ({
  ...pairings,
  rules: [rule("any", { conditions: [pinTo(code)] })],
});
const others = (base.profile["rulesets"] as Json[]).filter(({ id }) => id !== "pairings");
const live = (change: Json, version = 8) => ({
  version,
  digest: D2,
  profile: { ...base.profile, rulesets: [{ ...pairings, ...change }, ...others] } as Json,
});

const edits: Readonly<Record<DraftDomain, readonly [Json, Json]>> = (() => {
  const promo = findPromo(base.profile, "tableware-restock")!;
  const survey = findSurvey(base.profile, "discovery")!;
  const block = findBlock(base.profile, "care")!;
  const page = findLandingPage(base.profile, "studio")!;
  const experiment = findExperiment(base.profile, "checkout-pair")!;
  return {
    promos: [{ ...promo, heading: "Edited promo" }, promo],
    surveys: [{ ...survey, prompt: "Edited survey?" }, survey],
    blocks: [{ ...block, title: "Edited block" }, block],
    landingPages: [{ ...page, title: "Edited page" }, page],
    rulesets: [{ ...pairings, name: "Edited ruleset" }, pairings],
    experiments: [{ ...experiment, name: "Edited experiment" }, experiment],
  };
})();
const draftOf = (...domains: DraftDomain[]) =>
  domains.reduce<WorkspaceDraft | null>(
    (draft, domain) =>
      stageDomainEdit(draft, domain, base, createDomainEdit(domain, ...edits[domain])),
    null,
  )!;
const ALL: DraftDomain[] = ["promos", "surveys", "blocks", "landingPages", "rulesets"];

describe("ruleset drafts", () => {
  it("keeps the publish plan order while a newer version needs review", () => {
    const draft = draftOf("promos", "rulesets", "blocks");
    expect(stagedChanges(draft).map((change) => change.domain)).toEqual([
      "blocks",
      "promoPlacements",
      "rulesets",
    ]);
  });

  it("stages by ID and applies only what changed", () => {
    const draft = draftOf("rulesets");
    expect(createEdit(...edits.rulesets, "id")).toEqual(draft.rulesets["pairings"]);
    expect(draft.rulesets["pairings"]).toMatchObject({
      key: "pairings",
      changedFields: { name: "Edited ruleset" },
    });
    const newer = live({ maxResults: 4 });
    const candidate = applyStagedDraft(newer.profile, draft);
    expect(findRuleset(candidate, "pairings")).toEqual({
      ...pairings,
      maxResults: 4,
      name: "Edited ruleset",
    });
    const same = createDomainEdit("rulesets", pairings, pairings);
    expect(stageDomainEdit(draft, "rulesets", base, same)).toBeNull();
    const copy = duplicateRuleset(pairings, []);
    const added = stageDomainEdit(null, "rulesets", base, createDomainEdit("rulesets", copy, null));
    expect((applyStagedDraft(base.profile, added)["rulesets"] as Json[]).at(-1)).toEqual(copy);
  });

  it("merges unrelated live changes and asks about the rest", () => {
    const draft = draftOf("rulesets");
    const merged = reconcileDraftWithBaseline(draft, live({ maxResults: 4 }));
    if (merged.status !== "reapplicable") throw new Error("Unexpected conflict");
    expect(merged.draft.rulesets["pairings"]!.entry).toMatchObject({
      name: "Edited ruleset",
      maxResults: 4,
    });
    expect(reconcileDraftWithBaseline(draft, live({ name: "Live name" }))).toMatchObject({
      status: "conflict",
      conflicts: [{ domain: "rulesets", key: "pairings", field: "name" }],
    });
    const gone = { ...live({}), profile: { ...base.profile, rulesets: others } as Json };
    expect(reconcileDraftWithBaseline(draft, gone)).toMatchObject({
      conflicts: [{ field: "*", liveValue: null }],
    });
  });

  it("takes a loaded draft back out, and reports a ruleset whose ID was changed", () => {
    const draft = draftOf(...ALL);
    const applied = applyStagedDraft(base.profile, draft);
    expect(revertStagedDraft(applied, draft, base.profile)).toEqual({
      ok: true,
      profile: base.profile,
    });
    const renamed = structuredClone(applied);
    findRuleset(renamed, "pairings")!["id"] = "renamed";
    expect(revertStagedDraft(renamed, draft, base.profile)).toMatchObject({
      ok: false,
      unresolved: [{ domain: "rulesets", key: "pairings", matches: 0 }],
    });
  });

  it("clears published rulesets and still reads drafts saved before rulesets had an editor", () => {
    const draft = draftOf("blocks", "rulesets");
    const published = applyStagedDraft(base.profile, draftOf("rulesets"));
    expect(withoutPublished(draft, published)).toMatchObject({ rulesets: {} });
    expect(withoutPublished(draft, applyStagedDraft(base.profile, draft))).toBeNull();
    const { rulesets: _none, ...older } = draftOf("blocks");
    expect(parseDraft(JSON.stringify(older))).toEqual(draftOf("blocks"));
    expect(parseDraft(JSON.stringify(draft))).toEqual(draft);
    for (const rulesets of [[], "x", { other: draft.rulesets["pairings"] }])
      expect(parseDraft(JSON.stringify({ ...draft, rulesets }))).toBeNull();
  });
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sessionStorage.clear();
  for (const mock of Object.values(router)) mock.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const mount = (node: ReactNode) => act(async () => root.render(node));
const shown = (selector?: string) =>
  ((selector ? container.querySelector(selector) : container)?.textContent ?? "").replace(
    /\s+/g,
    " ",
  );
function button(name: string) {
  const match = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === name || b.getAttribute("aria-label") === name,
  );
  if (!match) throw new Error("No button " + name);
  return match;
}
const click = (name: string) => act(async () => button(name).click());
type Control = HTMLInputElement | HTMLSelectElement;
const SIMULATOR = ".promo-preview";
/** The nth control with this label. The simulator only counts when `scope` names it. */
function field(label: string, { nth = 0, scope = "main" } = {}) {
  const nodes = [...container.querySelectorAll(`${scope} label`)].filter(
    (node) =>
      node.textContent?.startsWith(label) && (scope === SIMULATOR || !node.closest(SIMULATOR)),
  );
  return nodes[nth]?.querySelector<Control>("input, select");
}
function enter(label: string, value: string, where?: { nth?: number; scope?: string }) {
  const node = field(label, where);
  if (!node) throw new Error("No field " + label);
  const select = node instanceof HTMLSelectElement;
  const proto = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  return act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(node, value);
    node.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
    node.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
}
const simulate = (label: string, value: string) => enter(label, value, { scope: SIMULATOR });
const outcome = () => {
  const summary = container.querySelector(`${SIMULATOR} [aria-live="polite"]`)?.cloneNode(true);
  if (!(summary instanceof HTMLElement)) return "";
  summary.querySelectorAll("details").forEach((detail) => detail.remove());
  return summary.textContent.trim().replace(/\s+/g, " ");
};
const offeredIds = () =>
  [...container.querySelectorAll(`details code.offer-id`)].map((code) => code.textContent);
const traces = () =>
  [...container.querySelectorAll(`${SIMULATOR} ol > li`)].map((node) =>
    [node.querySelector("h4")!.textContent, node.querySelector('[data-slot="badge"]')!.textContent]
      .join(" ")
      .replace(/\s+/g, " "),
  );
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));

const page = (over: Partial<Parameters<typeof RulesetsWorkspace>[0]> = {}) => (
  <ConvertShell reportingConfigured workspaceConfigured>
    <RulesetsWorkspace
      initialCheck
      source="live"
      version={7}
      digest={D1}
      profile={profile}
      applyEnabled
      tenantId={STORE}
      initialNew={false}
      {...over}
    />
  </ConvertShell>
);

function fakeApi(current: { version: number; digest: string; profile: Json }) {
  const applied: Json[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("/api/config/baseline"))
        return Response.json({ source: "live", applyEnabled: true, shopDomain: null, ...current });
      const body = JSON.parse(String(init?.body)) as Json;
      if (url.startsWith("/api/config/plan")) {
        const plan = review(body, current.profile as never);
        return plan.valid
          ? Response.json({ ...plan, currentDigest: current.digest })
          : Response.json({ error: "Check the profile." }, { status: 422 });
      }
      applied.push(body);
      return Response.json({
        applied: true,
        noOp: false,
        version: current.version + 1,
        digest: D3,
      });
    }),
  );
  return applied;
}

/** The values a cart item can have. */
const choices = (scope?: string) =>
  [...(field("Cart item", { scope }) as HTMLSelectElement).options].map(({ value }) => value);

/** The bodies of the live checks that were sent. */
function traceBodies() {
  const bodies: Json[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Json);
      return Response.json({ error: "rate_limited" }, { status: 429 });
    }),
  );
  return bodies;
}

const preview = (entry: Json, currency: string | null = "USD") =>
  mount(
    <main>
      <RulesetPreview entry={entry} profile={base.profile} currency={currency} />
    </main>,
  );

describe("live rule simulator", () => {
  it("follows the cart, the country and the order of the rules", async () => {
    await preview(pairings);
    expect(container.querySelector(".draft-outcomes details")).toBeNull();
    expect(shown(".draft-outcomes")).toMatch(
      /An earlier rule stopped|Earlier rules already filled/,
    );
    expect(container.querySelectorAll(".rule-preview .edit-card:last-child details")).toHaveLength(
      1,
    );
    expect(field("Shopper tags", { scope: SIMULATOR })!.closest("details")).toBeNull();
    expect(offeredIds()).toEqual(["linen-towel"]);
    expect(traces()).toEqual([
      expect.stringMatching(/^Rule 1.* Matched$/),
      expect.stringMatching(/^Rule 2.* Not checked$/),
    ]);
    await simulate("Quantity", "1");
    expect(offeredIds()).toEqual(["coaster-set"]);
    expect(traces()[0]).toMatch(/Did not match$/);
    await simulate("Country", "CA");
    expect(outcome()).toBe("No rule matched this simulated cart.");
    await simulate("Country", "other");
    expect(outcome()).toBe("Check the simulated cart above.");
    await simulate("Other country", "us");
    expect(offeredIds()).toEqual(["coaster-set"]);
    await simulate("Quantity", "100");
    expect(shown(SIMULATOR)).toContain("Enter a whole quantity from 1 to 99.");

    await simulate("Quantity", "2");
    const { rules } = formOf(pairings);
    await preview(built(pairings, { rules: moveRule(rules, 1, "up") }));
    expect(offeredIds()).toEqual(["coaster-set"]);
  });

  it.each<[string, Json, [string, string][]]>([
    ["subtotal", guided[0]!, [["Unit price", "30"]]],
    ["country", { ...guided[1], countries: ["CA"] }, [["Country", "CA"]]],
    ["product", { ...guided[2], productIds: ["bowl"] }, [["Cart product ID", "bowl"]]],
    [
      "variant",
      { ...guided[3], variantIds: ["bowl"] },
      [
        ["Cart item", "custom"],
        ["Custom variant ID", "bowl"],
      ],
    ],
    ["collection", { ...guided[4], operator: "any" }, [["Cart collection IDs", "sale"]]],
    ["product tag", guided[5]!, [["Cart tags", "gift, home"]]],
    [
      "item count",
      { type: "cart_line_count", mode: "distinct_lines", min: 3 },
      [["Other items in the cart", "2"]],
    ],
    ["customer tag", guided[7]!, [["Shopper tags", "vip"]]],
    ["past orders", guided[9]!, [["Past orders", "1"]]],
  ])("can test a %s condition", async (_name, condition, inputs) => {
    await preview(ruleset([rule("one", { conditions: [condition] })]));
    if (_name === "subtotal") await simulate("Unit price", "10");
    expect(outcome()).toBe("No rule matched this simulated cart.");
    for (const [label, value] of inputs) await simulate(label, value);
    expect(offeredIds()).toEqual(["one"]);
  });

  it("adds a cart line only for counting, up to the existing limit", async () => {
    await preview(
      ruleset([
        rule("one", { conditions: [{ type: "cart_line_count", mode: "distinct_lines", min: 2 }] }),
      ]),
    );
    expect(outcome()).toBe("No rule matched this simulated cart.");
    await click("Add cart item");
    expect(offeredIds()).toEqual(["one"]);
    await simulate("Other items in the cart", "50");
    expect(button("Add cart item").disabled).toBe(true);
  });

  it("can test a subscriber condition", async () => {
    await preview(
      ruleset([rule("one", { conditions: [{ type: "customer_subscriber", isSubscriber: true }] })]),
    );
    expect(outcome()).toContain("No rule matched");
    await act(async () => field("Shopper has a subscription", { scope: SIMULATOR })!.click());
    expect(offeredIds()).toEqual(["one"]);
  });

  it.each([
    [{ type: "collection_filter", collectionId: "sale" }, "your live catalog"],
    [{ type: "copurchase" }, "your order history"],
  ])("explains a matched rule that needs store data: %j", async (action, source) => {
    await preview(ruleset([rule("smart", { action })]));
    expect(outcome()).toBe(
      `Rule 1 matched. It picks products from ${source}, so they are not listed here.`,
    );
  });

  it("explains suppression, fallbacks and offers that are already in the cart", async () => {
    await preview(ruleset([rule("quiet", { action: { type: "no_products" } }), rule("next")]));
    expect(outcome()).toBe("Rule 1 matched and turns off recommendations for this cart.");
    const conditions = [{ type: "country_code", operator: "in", countries: ["CA"] }];
    await preview(
      ruleset([rule("ca", { conditions })], {
        fallbackAction: { type: "static_variants", variantIds: ["gift-card"] },
      }),
    );
    expect(outcome()).toContain("Product name unavailable from the fallback offer");
    expect(offeredIds()).toEqual(["gift-card"]);
    const inCart = { type: "static_variants", variantIds: ["stoneware-mug"] };
    await preview(ruleset([rule("mug", { action: inCart })]));
    expect(outcome()).toBe("Rule 1 matched, but it has nothing new to offer this cart.");
  });

  it.each<[string, Json, string]>([
    [
      "rejected",
      { type: "static_variants", variantIds: ["stoneware-mug"] },
      "No rule matched, and the fallback offer was skipped because none of its items were eligible for this cart. Already in the cart: Stoneware mug.",
    ],
    [
      "without a matching upgrade",
      { type: "variant_upgrade", upgrades: [{ fromVariantId: "bowl", toVariantId: "big-bowl" }] },
      "No rule matched, and the fallback offer was skipped because none of its items were eligible for this cart.",
    ],
    [
      "from store data",
      { type: "collection_filter", collectionId: "sale" },
      "No rule matched. The fallback offer needs your live store catalog to pick items.",
    ],
    ["of nothing", { type: "no_products" }, "No rule matched. The fallback shows no products."],
  ])("never claims that a fallback %s applies", async (_name, fallbackAction, expected) => {
    const conditions = [{ type: "country_code", operator: "in", countries: ["CA"] }];
    await preview(ruleset([rule("ca", { conditions })], { fallbackAction }));
    expect(outcome()).toBe(expected);
  });

  it("explains a skipped fallback after a rule that had nothing new", async () => {
    const inCart = { type: "static_variants", variantIds: ["stoneware-mug"] };
    await preview(ruleset([rule("mug", { action: inCart })], { fallbackAction: inCart }));
    expect(outcome()).toBe(
      "Rule 1 matched, but it has nothing new to offer this cart.The fallback offer was skipped because none of its items were eligible for this cart. Already in the cart: Stoneware mug.",
    );
  });

  it.each([
    ["JPY", "2500", "2499", "\u00a55,000"],
    ["KWD", "2.500", "2.499", "KWD\u00a05.000"],
  ])("prices the cart in %s", async (currency, price, less, subtotal) => {
    await preview(ruleset([rule("one", { conditions: [subtotalOf(5000)] })]), currency);
    expect(field(`Unit price (${currency})`, { scope: SIMULATOR })!.value).toBe(price);
    expect(field("Cart currency", { scope: SIMULATOR })).toBeUndefined();
    expect(shown(SIMULATOR)).toContain(`Subtotal ${subtotal}`.replace(/\s+/g, " "));
    expect(offeredIds()).toEqual(["one"]);
    await simulate("Unit price", less);
    expect(outcome()).toBe("No rule matched this simulated cart.");
  });

  it("counts minor units until someone picks a currency", async () => {
    const yen = rule("yen", { priority: 1, conditions: [subtotalOf(5000), pinTo("JPY")] });
    await preview(
      ruleset([yen, rule("any", { priority: 2, conditions: [subtotalOf(5000)] })]),
      null,
    );
    expect(shown(SIMULATOR)).toContain("Subtotal 5,000 minor units");
    expect(shown(SIMULATOR)).toContain("The simulated cart has no currency");
    expect(shown(SIMULATOR)).toContain("When subtotal is at least 5,000 minor units, recommend");
    expect(offeredIds()).toEqual(["any"]);
    await simulate("Cart currency", "KWD");
    expect(field("Unit price (KWD)", { scope: SIMULATOR })!.value).toBe("2.500");
    expect(shown(".cart-subtotal")).toBe("Subtotal KWD 5.000");
    await simulate("Cart currency", "JPY");
    expect(offeredIds()).toEqual(["yen", "any"]);
  });

  it("can switch to the currency a rule is limited to", async () => {
    await preview(ruleset([rule("yen", { conditions: [pinTo("JPY")] })]), "USD");
    expect(outcome()).toBe("No rule matched this simulated cart.");
    await simulate("Cart currency", "JPY");
    expect(offeredIds()).toEqual(["yen"]);
  });

  it.each([
    ["50000000000000", "Enter a smaller unit price or quantity."],
    ["1.005", "Enter a unit price as an amount of 0 or more with up to 2 decimals."],
  ])("refuses a unit price of %s", async (price, message) => {
    await preview(pairings);
    await simulate("Unit price", price);
    expect(shown(SIMULATOR)).toContain(message);
    expect(outcome()).toBe("Check the simulated cart above.");
  });

  it("still tests a disabled ruleset and says shoppers will not see it", async () => {
    await preview({ ...pairings, enabled: false });
    expect(shown(SIMULATOR)).toContain(
      "Off Shoppers will not receive offers from this rule set until you enable it.",
    );
    expect(offeredIds()).toEqual(["linen-towel"]);
  });
});

describe("rulesets workspace", () => {
  it.each([
    ["JPY", "5000", "7000", 7000],
    ["KWD", "5.000", "12.500", 12500],
  ])("edits subtotals in %s", async (code, initial, typed, minCents) => {
    await mount(page({ profile: storeIn(code), initialEditKey: "pairings" }));
    const label = `Minimum subtotal (${code})`;
    expect(field(label)!.value).toBe(initial);
    await enter(label, typed);
    await click("Save draft");
    expect(field(label)!.value).toBe(typed);
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets");
    expect((rulesOf(edit!.entry)[0]!["conditions"] as Json[])[0]).toEqual(subtotalOf(minCents));
  });

  it.each([
    ["no currency", unpriced],
    ["several currencies", storeIn("USD", "EUR")],
    ["a known and an unknown currency", storeIn("USD", "QQQ")],
  ])("edits subtotals in minor units for a store with %s", async (_name, store) => {
    await mount(page({ profile: store, initialEditKey: "pairings" }));
    expect(shown("main")).toContain(
      "Enter whole minor units (for example, 5000 for $50.00 or \u00a55,000).",
    );
    const label = "Minimum subtotal (minor units)";
    expect(field(label)!.value).toBe("5000");
    await enter(label, "50.00");
    expect(shown('[role="alert"]')).toContain("a whole number of minor units");
    await enter(label, "7000");
    await click("Save draft");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets");
    expect((rulesOf(edit!.entry)[0]!["conditions"] as Json[])[0]).toEqual(subtotalOf(7000));
  });

  it("saves 5000 as 5000 minor units next to an unknown currency", async () => {
    const [first, ...rest] = rulesOf(pairings);
    const [, ...conditions] = first!["conditions"] as Json[];
    const rulesets = [
      {
        ...pairings,
        rules: [{ ...first, conditions: [subtotalOf(1000), ...conditions] }, ...rest],
      },
      ...others,
    ];
    const store = parseConvertProfile({ ...storeIn("USD", "QQQ"), rulesets });
    if (!store.ok) throw new Error(store.errors.join("\n"));
    await mount(page({ profile: store.value, initialEditKey: "pairings" }));
    await enter("Minimum subtotal (minor units)", "5000");
    await click("Save draft");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets");
    expect((rulesOf(edit!.entry)[0]!["conditions"] as Json[])[0]).toEqual(subtotalOf(5000));
  });

  it.each([
    ["an unknown currency", pinTo("QQQ")],
    ["a group with an unknown currency", groupOf("all", pinTo("QQQ"))],
  ])("keeps amounts of a rule for %s in minor units", async (_name, pin) => {
    const limited = ruleset([rule("one", { conditions: [subtotalOf(5000), pin] })]);
    const rulesets = [...sample.rulesets, limited];
    const store = parseConvertProfile({ ...storeIn("USD"), rulesets });
    if (!store.ok) throw new Error(store.errors.join("\n"));
    await mount(page({ profile: store.value }));
    expect(shown("#ruleset-test")).toContain("subtotal is at least 5,000 minor units");
    expect(shown("#ruleset-test")).not.toContain("$50.00");

    await mount(page({ profile: store.value, initialEditKey: "test" }));
    const label = "Minimum subtotal (minor units)";
    expect(field(label)!.value).toBe("5000");
    expect(shown(".editor-extras")).toContain("subtotal is at least 5,000 minor units");
    for (const minCents of [7000, 5000]) {
      await enter(label, String(minCents));
      // Another change keeps the draft from matching the live store again.
      await enter("Priority", "3");
      await click("Save draft");
      expect(field(label)!.value).toBe(String(minCents));
      const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets");
      expect((rulesOf(edit!.entry)[0]!["conditions"] as Json[])[0]).toEqual(subtotalOf(minCents));
    }
  });

  it.each([
    ["a condition", pinTo("CHF")],
    ["a group", groupOf("all", pinTo("CHF"))],
  ])(
    "lists the currency that %s of a published rule starts a live check in",
    async (_name, pin) => {
      const published = { ...pairings, rules: [rule("any", { conditions: [pin] })] };
      const drafted = pairingsIn("JPY");
      const draft = stageDomainEdit(
        null,
        "rulesets",
        base,
        createDomainEdit("rulesets", drafted, published),
      );
      sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
      const bodies = traceBodies();
      await mount(page({ profile: { ...unpriced, rulesets: [published] } as never }));
      expect(shown("#ruleset-pairings")).toContain("currency is JPY");
      const select = field("Currency") as HTMLSelectElement;
      expect([...select.options].map(({ value }) => value)).toEqual(
        expect.arrayContaining(["CHF", "JPY"]),
      );
      expect(shown("main")).toContain("Subtotal CHF 50.00");
      expect(select.value).toBe("CHF");
      expect(select.selectedOptions[0]!.textContent).toBe("CHF");
      await click("Run live check");
      expect(bodies).toMatchObject([{ context: { cart: { currencyCode: "CHF" } } }]);
    },
  );

  it("runs live checks only in a currency someone chose or the store spells out", async () => {
    const bodies = traceBodies();
    await mount(page({ profile: unpriced }));
    expect(shown("#ruleset-pairings")).toContain("subtotal is at least 5,000 minor units");
    expect(shown("main")).toContain("Choose a cart currency to run a live check.");
    expect(shown("main")).toContain("Waiting for a live check");
    expect(field("Currency")!.closest("label")?.textContent).toContain("Choose a currency.");
    expect(button("Run live check").disabled).toBe(true);
    await enter("Currency", "JPY");
    await click("Run live check");
    expect(bodies[0]).toMatchObject({ context: { cart: { currencyCode: "JPY" } } });
  });

  it("never lets a draft rule choose the currency of a live check", async () => {
    const published = { ...pairings, rules: [rule("any")] };
    const drafted = { ...pairings, rules: [rule("any", { conditions: [pinTo("JPY")] })] };
    const yen = ruleset([rule("yen", { conditions: [pinTo("JPY")] })], { id: "yen" });
    const draft = stageDomainEdit(
      stageDomainEdit(null, "rulesets", base, createDomainEdit("rulesets", yen, null)),
      "rulesets",
      base,
      createDomainEdit("rulesets", drafted, published),
    );
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    const bodies = traceBodies();
    // Every rule on the page is limited to JPY, but none of the published ones are.
    await mount(page({ profile: { ...unpriced, rulesets: [published] } as never }));
    expect(shown("#ruleset-yen")).toContain("Draft changes");
    expect(field("Currency")!.value).toBe("minor");
    expect(shown("main")).toContain("Choose a cart currency to run a live check.");
    expect(shown("main")).toContain("Waiting for a live check");
    expect(field("Currency")!.closest("label")?.textContent).toContain("Choose a currency.");
    expect(button("Run live check").disabled).toBe(true);
    await enter("Currency", "JPY");
    await click("Run live check");
    expect(bodies).toMatchObject([{ context: { cart: { currencyCode: "JPY" } } }]);
  });

  it("keeps variants that only a draft has out of live checks", async () => {
    const [first, ...rest] = rulesOf(pairings);
    const action = { type: "static_variants", variantIds: ["draft-only-variant"] };
    const drafted = { ...pairings, rules: [{ ...first, action }, ...rest] };
    const draft = stageDomainEdit(
      null,
      "rulesets",
      base,
      createDomainEdit("rulesets", drafted, pairings),
    );
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    const bodies = traceBodies();

    await mount(page({ initialEditKey: "pairings" }));
    expect(choices(SIMULATOR)).toContain("draft-only-variant");
    await mount(page());
    expect(shown("#ruleset-pairings")).toContain("draft-only-variant");
    expect(choices()).toContain("linen-towel");
    expect(choices()).not.toContain("draft-only-variant");
    for (const choice of choices().filter((value) => value !== "custom")) {
      await enter("Cart item", choice);
      await click("Run live check");
    }
    expect(bodies).toHaveLength(choices().length - 1);
    expect(JSON.stringify(bodies)).not.toContain("draft-only-variant");

    await enter("Cart item", "custom");
    await enter("Custom variant ID", "typed-variant");
    await click("Run live check");
    expect(bodies.at(-1)).toMatchObject({
      context: { cart: { lines: [{ variantId: "typed-variant" }] } },
    });
  });

  it.each([
    ["50000000000000", "Enter a smaller unit price or quantity."],
    ["1.005", "Enter a unit price as an amount of 0 or more with up to 2 decimals."],
  ])("suppresses every check at a unit price of %s", async (price, message) => {
    await mount(page());
    expect(button("Run live check").disabled).toBe(false);
    await enter("Unit price", price);
    expect(shown("main")).toContain(message);
    expect(shown("#ruleset-pairings")).toContain("Check the simulated cart above.");
    expect(button("Run live check").disabled).toBe(true);
  });

  it("shows conflicting amounts in the currency of the store", async () => {
    for (const [store, words] of [
      [storeIn("JPY"), "\u00a55,000"],
      [unpriced, "5,000 minor units"],
    ] as const) {
      await act(async () => root.unmount());
      root = createRoot(container);
      sessionStorage.clear();
      const [first] = rulesOf(pairings);
      const rulesets = [{ ...pairings, rules: [{ ...first, priority: 8 }] }, ...others];
      fakeApi({ version: 8, digest: D2, profile: { ...(store as Json), rulesets } });
      await mount(page({ profile: store, initialEditKey: "pairings" }));
      await enter("Priority", "9");
      await click("Save draft");
      await click("Review changes");
      const values = [...container.querySelectorAll('[aria-label="Rules of pairings"] dd')];
      expect(values).toHaveLength(2);
      for (const { textContent } of values)
        expect(textContent).toContain(`subtotal is at least ${words}`);
    }
  });

  it.each([
    ["Keep live value", "KWD\u00a05.000"],
    ["Keep my edit", "\u00a55,000"],
  ])("shows a rule conflict in the currency settled by %s", async (choice, words) => {
    const [before, mine] = [storeWithTest("USD", 1000), storeWithTest("JPY", 5000)];
    const draft = (["blocks", "rulesets"] as const).reduce<WorkspaceDraft | null>(
      (staged, domain) => {
        const find = domain === "blocks" ? findBlock : findRuleset;
        const key = domain === "blocks" ? "bar-0" : "test";
        const edit = createDomainEdit(domain, find(mine, key)!, find(before, key)!);
        return stageDomainEdit(staged, domain, base, edit);
      },
      null,
    );
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    fakeApi({ version: 8, digest: D2, profile: storeWithTest("KWD", 2000) });
    await mount(page({ profile: before as unknown as typeof profile }));
    await click("Review changes");
    const values = () =>
      [...container.querySelectorAll('dialog [aria-label="Rules of test"] dd')].map(
        (node) => /subtotal is at least (.+?), recommend/.exec(node.textContent ?? "")?.[1],
      );
    expect(values()).toEqual(["KWD\u00a02.000", "\u00a55,000"]);

    const currency = container.querySelector('dialog [aria-label="Currency of bar-0"]')!;
    const pick = [...currency.querySelectorAll("button")].find(
      ({ textContent }) => textContent === choice,
    )!;
    await act(async () => pick.click());
    expect(container.querySelector('dialog [aria-label="Currency of bar-0"]')).toBeNull();
    expect(values()).toEqual(["KWD\u00a02.000", words]);
    const conflict = container.querySelector('dialog [aria-label="Rules of test"]')!;
    await act(async () =>
      [...conflict.querySelectorAll("button")]
        .find((b) => b.textContent === "Keep my edit")!
        .click(),
    );
    const amounts = [...container.querySelectorAll("dialog .plan-rows li")].find((line) =>
      line.textContent?.includes("Minimum subtotal"),
    );
    expect([...amounts!.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual([
      "KWD\u00a02.000",
      words,
    ]);
  });

  it("labels the rule count on narrow screens", async () => {
    await mount(page({ initialCheck: false }));
    expect(shown('tr[data-row-id="pairings"]')).toContain("Rules2");
  });

  it("says how rules run together", async () => {
    await mount(page({ initialCheck: false }));
    expect(shown("main")).toContain(
      "Rules run from top to bottom until a rule stops. A rule that shows no products can clear earlier offers.",
    );
  });

  it("edits, simulates, stages and publishes", async () => {
    const applied = fakeApi(base);
    await mount(page({ initialEditKey: "pairings" }));
    expect(shown("h1")).toBe("Tableware pairings");
    expect(button("Save draft").disabled).toBe(true);
    expect(offeredIds()).toEqual(["linen-towel"]);
    await enter("Minimum subtotal", "100");
    expect(offeredIds()).toEqual(["coaster-set"]);
    await enter("Minimum subtotal", "50.00");
    expect(button("Save draft").disabled).toBe(true);
    await enter("Minimum subtotal", "100");
    await click("Save draft");
    await click("Review changes");
    await click("Publish 1 change");
    const saved = findRuleset(applied[0]!["profile"] as Json, "pairings")!;
    const [first, ...rest] = rulesOf(pairings);
    const [subtotal, ...conditions] = first!["conditions"] as Json[];
    expect(saved).toEqual({
      ...pairings,
      rules: [{ ...first, conditions: [{ ...subtotal, minCents: 10000 }, ...conditions] }, ...rest],
    });
  });

  it("preserves the staged rule set after adding, editing, moving, removing and switching off", async () => {
    await mount(page({ initialEditKey: "pairings" }));
    await click("Add rule");
    await enter("Minimum subtotal", "35", { nth: 2 });
    await enter("Recommended products", ":manual:", { nth: 2 });
    await enter("Recommended variant IDs", "extra");
    await enter("Rule name", "Extra offer", { nth: 2 });
    await act(async () => field("Stops after a match", { nth: 2 })!.click());
    await click("Move up rule 3");
    await click("Remove rule 3");
    await act(async () => field("On")!.click());
    await click("Save draft");
    expect(shown('[role="alert"]')).toBe("");
    expect(stagedDomainEdits(readStoredDraft(SCOPE), "rulesets")).toHaveLength(1);
    expect(stagedDomainEdits(readStoredDraft(SCOPE), "rulesets")).toMatchSnapshot();
  });
  it("moves, sorts, adds and removes rules", async () => {
    await mount(page({ initialEditKey: "pairings" }));
    await click("Move down rule 1");
    expect(offeredIds()).toEqual(["coaster-set"]);
    expect(button("Move up rule 1").disabled).toBe(true);
    // Typing a priority sorts the rule once the field is left.
    await enter("Priority", "9");
    expect(offeredIds()).toEqual(["linen-towel"]);
    await click("Add rule");
    expect(shown(SIMULATOR)).toContain("1 rule is not finished and left out of this test.");
    expect(shown('[role="alert"]')).toContain("Rule 3: ");
    expect(button("Save draft").disabled).toBe(true);
    await click("Remove rule 3");
    await click("Remove rule 1");
    expect(offeredIds()).toEqual(["coaster-set"]);
    await click("Save draft");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets");
    expect(rulesOf(edit!.entry).map(({ id }) => id)).toEqual(["coasters"]);
  });

  it("places missing products beside the condition and keeps pair percentages separate from rule options", async () => {
    await mount(page({ initialEditKey: "pairings" }));
    await click("+ Add condition to rule 1");
    await enter("Condition type", "cart_contains_variant", { nth: 2 });
    expect(field("Variant IDs")?.closest("label")?.textContent).toContain(
      "Choose at least one variant.",
    );
    await enter("Condition type", "cart_contains_product", { nth: 2 });
    expect(field("Product IDs")?.closest("label")?.textContent).toContain(
      "Choose at least one product.",
    );
    await enter("Product IDs", "bowl");
    await enter("Action type", "copurchase");
    const shares = field("Minimum share of orders with both")?.closest("details");
    expect(shares?.open).toBe(true);
    expect(shares?.textContent).not.toContain("Maximum products");
    await enter("Minimum share of orders with both", "101");
    expect(shares?.open).toBe(true);
    expect(button("Save draft").disabled).toBe(true);
  });

  it("explains each missing offer even while the rule set name is empty", async () => {
    await mount(page({ initialNew: true }));
    await enter("Name", "");
    await click("Add rule");
    expect(button("Save draft").disabled).toBe(true);
    expect(shown(".rule-list")).toContain("Rule 1: Enter at least one variant ID.");
    expect(shown(".rule-list")).toContain("Rule 2: Enter at least one variant ID.");
    expect(shown(".rule-list")).toContain(
      "Rule 2: Condition 1: Enter a minimum, a maximum or both.",
    );
    await enter("Recommended products", "linen-towel");
    expect(shown(".rule-list")).not.toContain("Rule 1:");
    expect(shown(".rule-list")).toContain(
      "Rule 2: Condition 1: Enter a minimum, a maximum or both.",
    );
    expect(button("Save draft").disabled).toBe(true);
  });

  it("creates a ruleset and refuses an ID in use", async () => {
    await mount(page({ initialNew: true }));
    expect(shown("h1")).toBe("New rule set");
    await enter("Recommended products", "linen-towel");
    expect(offeredIds()).toEqual(["linen-towel"]);
    await enter("Recommended products", ":manual:");
    await enter("Recommended variant IDs", "teapot");
    await enter("Rule set ID", "pairings");
    expect(container.querySelector("form > details.technical")?.hasAttribute("open")).toBe(true);
    expect(shown('[role="alert"]')).toContain("ID pairings already exists.");
    await enter("Rule set ID", "spring");
    expect(offeredIds()).toEqual(["teapot"]);
    await click("Save draft");
    expect(router.replace).toHaveBeenCalledWith("/rulesets?edit=spring");
    const [edit] = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets");
    expect(edit).toMatchObject({ mode: "create", key: "spring" });
    expect(newRuleset("USD").rules).toHaveLength(1);
    expect(newRuleset("USD").rules[0]?.stopOnMatch).toBe(true);
  });

  it("shows saved advanced settings without letting them be edited", async () => {
    const advanced = parseConvertProfile({
      ...sample,
      rulesets: [...sample.rulesets, { ...everything, id: "advanced" }],
    });
    if (!advanced.ok) throw new Error(advanced.errors.join("\n"));
    await mount(page({ profile: advanced.value, initialEditKey: "advanced" }));
    expect(shown("main")).toContain("Saved advanced condition. It stays unchanged.");
    expect(shown("main")).toContain("fallback offer");
    expect(shown(SIMULATOR)).toContain("The simulated cart has no customer spend");
    await enter("Action type", "no_products");
    expect(shown("main")).toContain(
      "Changing the type removes saved settings: action copy overrides, custom line attributes.",
    );
    await enter("Action type", "static_variants");
    expect(button("Save draft").disabled).toBe(true);
  });

  it("duplicates a stale draft as it was drafted and lists it without reopening it", async () => {
    const mine = { ...pairings, name: "Mine" };
    const draft = stageDomainEdit(
      null,
      "rulesets",
      base,
      createDomainEdit("rulesets", mine, pairings),
    );
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    const newer = live({ maxResults: 4 });
    const loaded = page({
      initialCheck: false,
      ...newer,
      profile: newer.profile as unknown as typeof profile,
    });
    await mount(loaded);
    await click("Duplicate pairings");
    const copy = stagedDomainEdits(readStoredDraft(SCOPE), "rulesets").at(-1)!;
    expect(copy.entry).toEqual({
      ...mine,
      id: "pairings-copy",
      name: "Mine (copy)",
      enabled: false,
    });
    expect(router.push).toHaveBeenCalledWith("/rulesets?edit=pairings-copy");
    await mount(page({ initialEditKey: "pairings-copy" }));
    await mount(page({ initialCheck: false }));
    expect(router.push).toHaveBeenCalledOnce();
    expect(
      container.querySelector('a[href="/rulesets?edit=pairings-copy"]')?.closest("tr")?.textContent,
    ).toContain("Draft changes");
    expect(container.querySelector('[aria-label="Remove draft of wrapping"]')).toBeNull();
    await click("Remove draft of pairings-copy");
    expect(container.querySelector('[aria-label="Edit pairings-copy"]')).toBeNull();
  });

  it("checks offers against the published settings, never a draft", async () => {
    const note = "Live checks test the published store settings.";
    await mount(page());
    expect(shown("main")).not.toContain(note);
    const tracer = () =>
      [...container.querySelectorAll("select")]
        .flatMap((select) => [...select.options].map((option) => option.textContent))
        .join("|");
    const published = tracer();
    expect(published).toContain("Tableware pairings");
    const draft = stageDomainEdit(
      draftOf("blocks", "rulesets"),
      "rulesets",
      base,
      createDomainEdit("rulesets", duplicateRuleset(pairings, []), null),
    );
    sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount(page());
    expect(shown("main")).toContain(note);
    expect(shown("#ruleset-pairings h2")).toContain("Edited ruleset");
    expect(tracer()).toBe(published);
  });

  it("keeps the list usable on its own", async () => {
    await mount(<Sandbox rulesets={sample.rulesets} />);
    expect(shown()).not.toMatch(/Draft changes|Live checks test/);
    expect(shown("#ruleset-pairings details")).toContain("ID pairings");
  });

  it("shows conflicting rules in plain words, and discards", async () => {
    const [first] = rulesOf(pairings);
    fakeApi(live({ rules: [{ ...first, priority: 8 }] }));
    await mount(page({ initialEditKey: "pairings" }));
    await click("Remove rule 1");
    await click("Save draft");
    await click("Review changes");
    const conflict = 'dialog [aria-label="Rules of pairings"]';
    const words = [...container.querySelectorAll(`${conflict} dd`)].map((node) => node.textContent);
    expect(words[0]).toMatch(/^Rule 1, .*linen.*subtotal is at least \$50\.00.*priority 8$/);
    expect(words[1]).toMatch(/^Rule 1, .*recommend coaster-set.*priority 2$/);
    expect(words.join()).not.toMatch(/[{}]/);
    expect(shown(`${conflict} details pre`)).toContain('"id": "linen"');
    await click("Discard all");
    expect(router.push).toHaveBeenCalledWith("/rulesets");
    expect(sessionStorage).toHaveLength(0);
  });

  it("names a ruleset that live removed", async () => {
    fakeApi({ version: 8, digest: D2, profile: { ...base.profile, rulesets: others } });
    await mount(page({ initialEditKey: "pairings" }));
    await enter("Name", "Mine");
    await click("Save draft");
    await click("Review changes");
    expect(shown("dialog h3")).toBe("Whole ruleset");
    expect(shown("dialog")).toContain("Removed from the storeYour draft valueMine");
  });
});

const open = async (draft: WorkspaceDraft) => {
  fakeApi(base);
  sessionStorage.setItem(draftStorageKey(SCOPE), JSON.stringify(draft));
  await mount(
    <ConvertShell reportingConfigured workspaceConfigured>
      <Editor
        initialProfile={JSON.stringify(profile, null, 2)}
        baselinePlan={review(profile, profile)}
        currentVersion={7}
        currentDigest={D1}
        applyEnabled
        workspace={{ ...base, source: "live", applyEnabled: true, tenantId: STORE }}
        initialView="source"
      />
    </ConvertShell>,
  );
};
const source = () => container.querySelector<HTMLTextAreaElement>("#profile")!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      source(),
      value,
    );
    source().dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("configuration handoff for all five parts", () => {
  it("loads and discards every part together", async () => {
    const all = draftOf(...ALL);
    await open(all);
    expect(shown(".staged-banner")).toContain(
      "You have 5 draft changes from Promos, Surveys, Blocks, Landing pages and Offer rules.",
    );
    const before = source().value;
    await click("Load draft changes");
    await settle();
    expect(JSON.parse(source().value)).toEqual(
      JSON.parse(JSON.stringify(applyStagedDraft(base.profile, all))),
    );
    await click("Discard all");
    expect(JSON.parse(source().value)).toEqual(JSON.parse(before));
    expect(sessionStorage).toHaveLength(0);
  });

  it("keeps Apply off when a loaded ruleset got another ID before Discard", async () => {
    await open(draftOf("rulesets"));
    await click("Load draft changes");
    await settle();
    await type(source().value.replace('"id": "pairings"', '"id": "renamed"'));
    await click("Discard all");
    expect(shown()).toContain("Source JSON no longer has rule set pairings.");
    expect(shown()).toContain("Make each ID name exactly one entry.");
    expect(button("Publish").disabled).toBe(true);
    await type(source().value.replace('"id": "renamed"', '"id": "pairings"'));
    await click("Discard all");
    expect(findRuleset(JSON.parse(source().value) as Json, "pairings")!["name"]).toBe(
      pairings["name"],
    );
  });
});

it("never offers an editable sample when a configured store cannot be loaded", async () => {
  vi.stubEnv("CONVERT_CONFIG_EXPORT_URL", "https://export.example.org/v1/config/export");
  vi.stubEnv("CONVERT_TENANT_ID", STORE);
  headerMock.mockResolvedValue(new Headers({ authorization: "Bearer gateway-user-credential" }));
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async () => Response.json({ error: "down" }, { status: 503 })),
  );
  for (const query of [{}, { edit: "pairings" }, { new: "1" }]) {
    const html = render(await Rulesets({ searchParams: Promise.resolve(query) }));
    expect(html).toContain('role="alert"');
    expect(html).not.toMatch(/Sample data|Tableware pairings|New ruleset|<form/);
  }
});
