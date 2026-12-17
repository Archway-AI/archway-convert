import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  evaluateRulesetWasm,
  loadConvertKernelWasm,
} from "../../packages/rules-engine/dist/index.js";

const ruleset = {
  id: "bench",
  name: "100 rules",
  version: 1,
  enabled: true,
  maxResults: 12,
  rules: Array.from({ length: 100 }, (_, i) => ({
    id: "r" + i,
    priority: i % 5,
    match: "all",
    conditions: [
      { type: "cart_subtotal", minCents: 1000 },
      { type: "country_code", operator: "in", countries: ["US", "CA"] },
      { type: "line_attribute", key: "gift", operator: "equals", value: "true", scope: "no_line" },
    ],
    action: { type: "static_variants", variantIds: ["v" + (i % 10)] },
  })),
};
const context = {
  countryCode: "US",
  cart: {
    currencyCode: "USD",
    subtotalCents: 2500,
    lines: [{ lineId: "1", productId: "p", variantId: "base", quantity: 1, unitPriceCents: 2500 }],
  },
};
const input = JSON.stringify({ ruleset, context });
const wasm = await loadConvertKernelWasm(undefined, "wasm");
const ts = await loadConvertKernelWasm(undefined, "ts");
function batch(kernel) {
  let total = 0;
  for (let i = 0; i < 120; i++) {
    const start = performance.now();
    const result = evaluateRulesetWasm(kernel, ruleset, context);
    const ms = performance.now() - start;
    assert.equal(result.matchedRuleIds.length, 100);
    assert.equal(result.candidates.length, 10);
    if (i >= 20) total += ms;
  }
  return total / 100;
}
const times = { native: [], wasm: [], ts: [] };
for (let i = 0; i < 7; i++) {
  times.native.push(
    Number(execFileSync("target/release/examples/latency", [], { input, encoding: "utf8" })),
  );
  for (const mode of i % 2 ? ["ts", "wasm"] : ["wasm", "ts"])
    times[mode].push(batch(mode === "wasm" ? wasm : ts));
}
assert.deepEqual(wasm.telemetry, { wasmEntries: 840, wasmSuccesses: 840, fallbackCalls: 0 });
for (const [name, runs] of Object.entries(times)) {
  const sorted = runs.toSorted((a, b) => a - b);
  console.log(name, "ms/call median, min, max", sorted[3], sorted[0], sorted[6]);
}
