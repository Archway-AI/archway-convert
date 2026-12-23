// CI performance and size budget gate. Measures the built repository and exits 1 when any budget is exceeded or
// an artifact is missing. Build first: `pnpm --filter @archwayai/convert-rules-engine build && pnpm --filter
// @archway/convert-sdk build`. Prints a Markdown table, or JSON with `--json`. Budgets: docs/performance-budgets.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const root = resolve(import.meta.dirname, "..");
const json = process.argv.includes("--json");

/** Hard ceilings. Change one only with a measured reason recorded in docs/performance-budgets.md. */
export const BUDGETS = Object.freeze({
  // 808,779 bytes measured with the net-margin kernel (785,666 at 83e189f); the 256 KiB goal is tracked in the doc.
  wasmBytes: 800 * 1024,
  // 15 emitted core modules: 65,217 raw / 21,438 gzip bytes measured on this branch (~10% headroom each).
  sdkCoreRawBytes: 70 * 1024,
  sdkCoreGzipBytes: 23 * 1024,
  // 4 opt-in subpath core modules (review-proof, onsite-survey, configurable, quiz): 7,214 gzip bytes measured.
  sdkOptInGzipBytes: 8 * 1024,
  rulesP99Ms: 2.0,
  bucketingP99Ms: 0.5,
});

const RULE_ITERATIONS = 1_000;
const RULE_WARMUP = 200;
const BUCKET_ASSIGNMENTS = 10_000;
const BUCKET_WARMUP = 1_000;

const rows = [];
const errors = [];

function record(name, measured, budget, unit, extra = {}) {
  const passed = Number.isFinite(measured) && measured <= budget;
  rows.push({ name, measured, budget, unit, passed, ...extra });
}

function fail(message) {
  errors.push(message);
}

function percentile(sorted, fraction) {
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length))) - 1];
}

function summarize(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  return {
    samples: sorted.length,
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: sorted.at(-1),
  };
}

function git(...args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function metadata() {
  const cpus = os.cpus();
  return {
    measuredAt: new Date().toISOString(),
    revision: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain") !== "",
    host: os.hostname(),
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: cpus[0]?.model ?? "unknown",
    logicalCpus: cpus.length,
    memoryGiB: Math.round(os.totalmem() / 1024 ** 3),
    node: process.version,
    v8: process.versions.v8,
  };
}

// --- sizes -------------------------------------------------------------------------------------------------

const wasmPath = join(root, "packages/rules-engine/wasm/convert_kernel.wasm");
if (existsSync(wasmPath)) {
  const bytes = statSync(wasmPath).size;
  const meta = JSON.parse(
    readFileSync(join(root, "packages/rules-engine/wasm/convert_kernel.meta.json"), "utf8"),
  );
  if (meta.wasmBytes !== bytes)
    fail(`convert_kernel.meta.json says ${meta.wasmBytes} bytes, file has ${bytes}`);
  record("convert_kernel.wasm size", bytes, BUDGETS.wasmBytes, "bytes", { goal: 262_144 });
} else {
  fail(`missing ${wasmPath}`);
}

// `--sdk-core <dir>` measures another build output (the regression test points it at an empty directory).
const sdkCoreArg = process.argv.indexOf("--sdk-core");
const sdkCore =
  sdkCoreArg === -1
    ? join(root, "packages/sdk/dist/core")
    : resolve(process.argv[sdkCoreArg + 1] ?? "");
/** Modules shipped only through their own opt-in subpath export; budgeted apart so they never inflate the root. */
export const SDK_OPT_IN_SUBPATH_MODULES = Object.freeze([
  "configurable-pack.js",
  "onsite-survey.js",
  "quiz.js",
  "review-proof.js",
]);
if (existsSync(sdkCore)) {
  const all = readdirSync(sdkCore).filter((name) => name.endsWith(".js"));
  const files = all.filter((name) => !SDK_OPT_IN_SUBPATH_MODULES.includes(name));
  const optIn = all.filter((name) => SDK_OPT_IN_SUBPATH_MODULES.includes(name));
  if (files.length === 0) {
    // An empty or wiped dist would otherwise measure 0 bytes and pass every size budget.
    fail("packages/sdk/dist/core has no .js files: run pnpm --filter @archway/convert-sdk build");
  } else {
    const sizes = (names) => {
      let raw = 0;
      let gzip = 0;
      for (const name of names) {
        const bytes = readFileSync(join(sdkCore, name));
        raw += bytes.byteLength;
        gzip += gzipSync(bytes, { level: 9 }).byteLength;
      }
      return { raw, gzip };
    };
    const core = sizes(files);
    record("@archway/convert-sdk core ESM (raw)", core.raw, BUDGETS.sdkCoreRawBytes, "bytes", {
      files: files.length,
    });
    record(
      "@archway/convert-sdk core ESM (gzip -9, per module)",
      core.gzip,
      BUDGETS.sdkCoreGzipBytes,
      "bytes",
      { files: files.length },
    );
    const missing = SDK_OPT_IN_SUBPATH_MODULES.filter((name) => !optIn.includes(name));
    if (missing.length > 0) fail(`packages/sdk/dist/core is missing ${missing.join(", ")}`);
    record(
      "@archway/convert-sdk opt-in subpath ESM (gzip -9, per module)",
      sizes(optIn).gzip,
      BUDGETS.sdkOptInGzipBytes,
      "bytes",
      { files: optIn.length },
    );
  }
} else {
  fail("missing packages/sdk/dist/core: run pnpm --filter @archway/convert-sdk build");
}

// --- latency -----------------------------------------------------------------------------------------------

const enginePath = join(root, "packages/rules-engine/dist/index.js");
if (existsSync(enginePath)) {
  const engine = await import(pathToFileURL(enginePath).href);
  await benchmarkRules(engine);
  benchmarkBucketing(engine);
} else {
  fail(
    "missing packages/rules-engine/dist: run pnpm --filter @archwayai/convert-rules-engine build",
  );
}

/** 50 rules over the condition and action types merchants use, against a 10-line cart. `maxResults` is high enough
 * that no rule is skipped once the result list fills, so every one of the 50 rules is evaluated. */
function rulesFixture() {
  const lines = Array.from({ length: 10 }, (_, i) => ({
    lineId: `line-${i}`,
    productId: `prod-${i}`,
    variantId: `var-${i}`,
    sku: `SKU-${i}`,
    quantity: 1 + (i % 3),
    unitPriceCents: 1_500 + i * 250,
    collectionIds: [`col-${i % 4}`],
    tags: [i % 2 ? "apparel" : "gift", `tier-${i % 3}`],
    attributes: i === 3 ? [{ key: "engraving", value: "yes" }] : [],
  }));
  const subtotalCents = lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0);
  const catalog = Array.from({ length: 40 }, (_, i) => ({
    productId: `cat-p-${i}`,
    variantId: `cat-v-${i}`,
    priceCents: 900 + i * 100,
    collectionIds: [`col-${i % 4}`],
    available: i % 7 !== 0,
    bestsellerRank: i + 1,
  }));
  const copurchaseEdges = lines.flatMap((line, i) =>
    [0, 1, 2].map((k) => ({
      sourceProductId: line.productId,
      targetProductId: `cat-p-${(i * 3 + k) % 40}`,
      targetVariantId: `cat-v-${(i * 3 + k) % 40}`,
      cooccurrenceCount: 20 + k,
      support: 0.02 + k / 100,
      confidence: 0.3 + k / 10,
      lift: 1.5 + k,
    })),
  );
  const conditionSets = [
    (i) => [{ type: "cart_subtotal", minCents: 1_000 * (i % 5) }],
    (i) => [
      { type: "cart_contains_product", operator: "any", productIds: [`prod-${i % 12}`, "prod-x"] },
    ],
    (i) => [{ type: "cart_contains_collection", operator: "any", collectionIds: [`col-${i % 5}`] }],
    (i) => [{ type: "cart_contains_tag", operator: i % 2 ? "any" : "none", tags: ["gift"] }],
    () => [{ type: "country_code", operator: "in", countries: ["US", "CA", "GB"] }],
    (i) => [{ type: "cart_line_count", min: i % 4, mode: "distinct_lines" }],
    () => [{ type: "customer_tag", operator: "any", tags: ["vip"] }],
    () => [
      {
        type: "line_attribute",
        key: "engraving",
        operator: "equals",
        value: "yes",
        scope: "any_line",
      },
    ],
    () => [{ type: "utm_param", param: "utm_source", operator: "in", values: ["email", "sms"] }],
    (i) => [
      {
        type: "group",
        match: "any",
        conditions: [
          { type: "customer_order_count", min: i % 3 },
          { type: "currency_code", operator: "in", currencies: ["USD"] },
        ],
      },
    ],
  ];
  const actions = [
    (i) => ({ type: "static_variants", variantIds: [`cat-v-${i % 40}`, `cat-v-${(i + 5) % 40}`] }),
    (i) => ({
      type: "collection_filter",
      collectionId: `col-${i % 4}`,
      sortBy: "bestselling",
      limit: 4,
    }),
    () => ({ type: "copurchase", source: "cart_products", minConfidence: 0.2, limit: 4 }),
    (i) => ({
      type: "variant_upgrade",
      upgrades: [{ fromVariantId: `var-${i % 10}`, toVariantId: `cat-v-${i % 40}` }],
    }),
  ];
  const rules = Array.from({ length: 50 }, (_, i) => ({
    id: `rule-${i}`,
    priority: i % 7,
    match: i % 3 === 0 ? "any" : "all",
    conditions: [
      ...conditionSets[i % conditionSets.length](i),
      ...conditionSets[(i + 3) % conditionSets.length](i),
    ],
    action: actions[i % actions.length](i),
  }));
  const ruleset = {
    id: "perf-budget",
    name: "50 rules",
    version: 1,
    enabled: true,
    maxResults: 100,
    rules,
  };
  const context = {
    countryCode: "US",
    customer: { tags: ["vip"], orderCount: 3, totalSpentCents: 52_000 },
    utm: { utm_source: "email" },
    cart: { currencyCode: "USD", subtotalCents, lines },
    catalog,
    copurchaseEdges,
  };
  return { ruleset, context };
}

function time(iterations, warmup, run) {
  for (let i = 0; i < warmup; i++) run(i);
  const samples = Array.from({ length: iterations }, () => 0);
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    run(i);
    samples[i] = performance.now() - start;
  }
  return summarize(samples);
}

async function benchmarkRules(engine) {
  const { ruleset, context } = rulesFixture();
  const astErrors = engine.validateRulesetAst(ruleset);
  assert.deepEqual(astErrors, [], "benchmark ruleset must be valid");
  const reference = engine.evaluateRuleset(ruleset, context);
  assert.ok(
    reference.matchedRuleIds.length >= 20,
    `only ${reference.matchedRuleIds.length} rules matched`,
  );
  assert.ok(reference.candidates.length > 0, "benchmark ruleset produced no candidates");
  const extra = {
    rules: 50,
    cartLines: 10,
    matchedRules: reference.matchedRuleIds.length,
    iterations: RULE_ITERATIONS,
    warmup: RULE_WARMUP,
  };

  const ts = time(RULE_ITERATIONS, RULE_WARMUP, () => engine.evaluateRuleset(ruleset, context));
  record("rules engine p99 (TypeScript, API hot path)", ts.p99Ms, BUDGETS.rulesP99Ms, "ms", {
    ...extra,
    ...ts,
  });

  const kernel = await engine.loadConvertKernelWasm(undefined, "wasm");
  const wasmResult = engine.evaluateRulesetWasm(kernel, ruleset, context);
  assert.deepEqual(
    wasmResult.matchedRuleIds,
    reference.matchedRuleIds,
    "WASM and TS kernels disagree",
  );
  const wasm = time(RULE_ITERATIONS, RULE_WARMUP, () =>
    engine.evaluateRulesetWasm(kernel, ruleset, context),
  );
  if (kernel.telemetry.fallbackCalls !== 0)
    fail(`WASM kernel fell back ${kernel.telemetry.fallbackCalls} times`);
  record("rules engine p99 (WASM kernel)", wasm.p99Ms, BUDGETS.rulesP99Ms, "ms", {
    ...extra,
    ...wasm,
  });
}

function benchmarkBucketing(engine) {
  const experiment = {
    experimentId: "exp-perf",
    status: "running",
    variants: [
      { variantKey: "control", weight: 45, isHoldout: false },
      { variantKey: "treatment", weight: 45, isHoldout: false },
      { variantKey: "holdout", weight: 10, isHoldout: true },
    ],
  };
  const tenantSecret = "perf-budget-tenant-secret-0123456789abcdef";
  const counts = {};
  const stats = time(BUCKET_ASSIGNMENTS, BUCKET_WARMUP, (i) => {
    const result = engine.assignExperimentBucket({
      tenantSecret,
      tenantId: "tenant-perf",
      subjectToken: `session-${i}`,
      experiment,
    });
    if (result.assigned) counts[result.variantKey] = (counts[result.variantKey] ?? 0) + 1;
  });
  const assigned = Object.values(counts).reduce((sum, n) => sum + n, 0);
  if (assigned !== BUCKET_ASSIGNMENTS + BUCKET_WARMUP)
    fail(`only ${assigned} assignments succeeded`);
  record("experiment HMAC bucketing p99", stats.p99Ms, BUDGETS.bucketingP99Ms, "ms", {
    assignments: BUCKET_ASSIGNMENTS,
    warmup: BUCKET_WARMUP,
    ...stats,
  });
}

// --- report ------------------------------------------------------------------------------------------------

const passed = errors.length === 0 && rows.every((row) => row.passed);
const meta = metadata();
const fmt = (row, value) =>
  value === undefined ? "" : row.unit === "ms" ? value.toFixed(4) : value.toLocaleString("en-US");

if (json) {
  console.log(JSON.stringify({ passed, metadata: meta, budgets: rows, errors }, null, 2));
} else {
  console.log("## Performance budgets\n");
  console.log(`Revision \`${meta.revision}\`${meta.dirty ? " (dirty)" : ""}, ${meta.measuredAt}`);
  console.log(
    `${meta.cpu} (${meta.logicalCpus} logical CPUs, ${meta.memoryGiB} GiB), ${meta.platform}, Node ${meta.node}, V8 ${meta.v8}\n`,
  );
  console.log("| Check | Measured | Budget | p50 | p95 | Result |");
  console.log("| --- | ---: | ---: | ---: | ---: | --- |");
  for (const row of rows) {
    console.log(
      `| ${row.name} | ${fmt(row, row.measured)} ${row.unit} | ${fmt(row, row.budget)} ${row.unit} | ${fmt(row, row.p50Ms)} | ${fmt(row, row.p95Ms)} | ${row.passed ? "pass" : "**FAIL**"} |`,
    );
  }
  for (const error of errors) console.log(`\n**Error:** ${error}`);
  console.log(`\n${passed ? "All budgets pass." : "Budget gate FAILED."}`);
}
process.exit(passed ? 0 : 1);
