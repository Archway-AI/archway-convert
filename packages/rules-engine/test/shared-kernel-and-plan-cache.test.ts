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
