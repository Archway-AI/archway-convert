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
const args = process.argv.slice(2);
const gate = args.includes("--gate");
const wasmOnly = args.includes("--wasm-only");
const jsonOutput = args.includes("--json");
const maxArg = args.find((arg) => arg.startsWith("--max-wasm-ms="));
const maxWasmMs = maxArg === undefined ? 1.0 : Number(maxArg.slice("--max-wasm-ms=".length));
assert.ok(Number.isFinite(maxWasmMs) && maxWasmMs > 0, "--max-wasm-ms must be a positive number");
const input = JSON.stringify({ ruleset, context });
const wasm = await loadConvertKernelWasm(undefined, "wasm");
const ts = await loadConvertKernelWasm(undefined, "ts");
const wasmSamples = [];
function batch(kernel) {
  let total = 0;
  for (let i = 0; i < 120; i++) {
    const start = performance.now();
    const result = evaluateRulesetWasm(kernel, ruleset, context);
    const ms = performance.now() - start;
    assert.equal(result.matchedRuleIds.length, 100);
    assert.equal(result.candidates.length, 10);
    if (i >= 20) {
      total += ms;
      if (kernel === wasm) wasmSamples.push(ms);
    }
  }
  return total / 100;
}
const times = { native: [], wasm: [], ts: [] };
for (let i = 0; i < 7; i++) {
  if (!wasmOnly) {
    times.native.push(
      Number(execFileSync("target/release/examples/latency", [], { input, encoding: "utf8" })),
    );
  }
  for (const mode of i % 2 ? ["ts", "wasm"] : ["wasm", "ts"])
    times[mode].push(batch(mode === "wasm" ? wasm : ts));
}
assert.deepEqual(wasm.telemetry, { wasmEntries: 840, wasmSuccesses: 840, fallbackCalls: 0 });
function percentile(sorted, fraction) {
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length))) - 1];
}
const sortedSamples = wasmSamples.toSorted((a, b) => a - b);
const summary = {
  rules: 100,
  samples: sortedSamples.length,
  p50Ms: percentile(sortedSamples, 0.5),
  p95Ms: percentile(sortedSamples, 0.95),
  p99Ms: percentile(sortedSamples, 0.99),
  maxMs: sortedSamples.at(-1),
  fallbackCalls: wasm.telemetry.fallbackCalls,
  maxWasmMs,
};
const failures = [];
if (!(summary.p50Ms < maxWasmMs))
  failures.push(`wasm median ${summary.p50Ms.toFixed(4)}ms is not below ${maxWasmMs}ms`);
if (summary.fallbackCalls !== 0)
  failures.push(`wasm used ${summary.fallbackCalls} fallback calls (expected 0)`);

if (jsonOutput) {
  console.log(JSON.stringify({ ...summary, gate, wasmOnly, passed: failures.length === 0 }));
} else {
  for (const [name, runs] of Object.entries(times)) {
    if (runs.length === 0) continue;
    const sorted = runs.toSorted((a, b) => a - b);
    console.log(name, "ms/call median, min, max", sorted[3], sorted[0], sorted[6]);
  }
  if (gate) {
    console.log(
      "wasm per-call ms p50, p95, p99, max",
      summary.p50Ms,
      summary.p95Ms,
      summary.p99Ms,
      summary.maxMs,
    );
  }
}
if (gate && failures.length > 0) {
  for (const failure of failures) console.error("benchmark gate failed:", failure);
  process.exit(1);
}
