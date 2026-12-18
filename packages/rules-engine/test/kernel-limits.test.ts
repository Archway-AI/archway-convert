import { expect, it } from "vitest";
import {
  evaluateRuleset,
  evaluateRulesetWasm,
  loadConvertKernelWasm,
  type EvaluationContext,
  type Ruleset,
} from "../src/index.ts";

const ruleset: Ruleset = {
  id: "bench",
  name: "reverse-sorted cart",
  version: 1,
  enabled: true,
  maxResults: 12,
  rules: Array.from({ length: 20 }, (_, i) => ({
    id: "r" + i,
    priority: i % 5,
    match: "all" as const,
    conditions: [
      { type: "cart_subtotal" as const, minCents: 1000 },
      { type: "country_code" as const, operator: "in" as const, countries: ["US", "CA"] },
    ],
    action: { type: "static_variants" as const, variantIds: ["v" + (i % 10)] },
  })),
};

function nested(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < depth; i++) node = { child: node };
  return node;
}

it("throws a RangeError instead of silently skipping validation past the depth cap", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const context = (depth: number) =>
    ({
      cart: { lines: [], currencyCode: "USD", subtotalCents: 2500 },
      extra: nested(depth),
    }) as unknown as EvaluationContext;
  expect(() => evaluateRulesetWasm(kernel, ruleset, context(100))).toThrow(
    new RangeError("Kernel input exceeds maximum nesting depth"),
  );
  expect(() => evaluateRulesetWasm(kernel, ruleset, context(10))).not.toThrow();
});

it("evaluates a 500-line reverse-sorted cart identically to the TS reference within budget", async () => {
  const wasm = await loadConvertKernelWasm(undefined, "wasm");
  const lines = Array.from({ length: 500 }, (_, i) => {
    const n = 500 - i;
    return {
      lineId: String(n).padStart(4, "0"),
      productId: "p" + n,
      variantId: "v" + n,
      quantity: 1,
      unitPriceCents: n * 10,
    };
  });
  const context: EvaluationContext = {
    countryCode: "US",
    cart: {
      currencyCode: "USD",
      subtotalCents: lines.reduce((sum, line) => sum + line.unitPriceCents, 0),
      lines,
    },
  };
  const expected = evaluateRuleset(ruleset, context);
  const samples: number[] = [];
  for (let i = 0; i < 40; i++) {
    const start = performance.now();
    const actual = evaluateRulesetWasm(wasm, ruleset, context);
    samples.push(performance.now() - start);
    expect(actual.matchedRuleIds).toEqual(expected.matchedRuleIds);
    expect(actual.candidates).toEqual(expected.candidates);
  }
  expect(wasm.telemetry.fallbackCalls).toBe(0);
  const p95 = samples.toSorted((a, b) => a - b)[Math.ceil(0.95 * samples.length) - 1]!;
  // The in-process budget is generous (CI noise); the strict 1 ms gate lives in crates/convert-kernel/benchmark.mjs.
  expect(p95).toBeLessThan(50);
});
