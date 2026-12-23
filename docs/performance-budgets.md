# Performance budgets

`scripts/check-perf-budgets.mjs` measures the built repository and exits 1 when any budget is exceeded or an
artifact it needs is missing. It does not skip a check that cannot run: an SDK `dist/core` with no `.js` files
fails instead of passing at 0 bytes. `pnpm perf:check` runs it, and `pnpm verify` runs it after `wasm:check`.

```sh
pnpm --filter @archwayai/convert-rules-engine build
pnpm --filter @archway/convert-sdk build
node scripts/check-perf-budgets.mjs          # Markdown table
node scripts/check-perf-budgets.mjs --json   # the same numbers as JSON
```

Every run prints the revision, whether the tree was dirty, the time, CPU model, logical CPU count, memory, OS,
Node and V8 versions. Latency numbers only compare across runs with the same hardware and runtime.

## Budgets

| Check                                                                          | Budget                  | Why this number                                                  |
| ------------------------------------------------------------------------------ | ----------------------- | ---------------------------------------------------------------- |
| `packages/rules-engine/wasm/convert_kernel.wasm` size                          | 819,200 bytes (800 KiB) | 808,779 bytes measured (net-margin kernel); ~1.3% headroom.      |
| `@archway/convert-sdk` `dist/core/*.js`, raw total                             | 71,680 bytes (70 KiB)   | 65,217 bytes measured; ~10% headroom.                            |
| `@archway/convert-sdk` `dist/core/*.js`, level-9 gzip summed per module        | 23,552 bytes (23 KiB)   | 21,438 bytes measured; ~10% headroom.                            |
| `@archway/convert-sdk` opt-in subpath core modules, level-9 gzip summed        | 8,192 bytes (8 KiB)     | 7,214 bytes measured; ~13% headroom.                             |
| Rules engine, TypeScript evaluator (what `apps/api` calls), p99 per evaluation | < 2.0 ms                | Offer, checkout-block and post-purchase routes run it inline.    |
| Rules engine, WASM kernel, p99 per evaluation                                  | < 2.0 ms                | Same ruleset through the JSON ABI, so serialization is included. |
| Experiment HMAC bucketing, p99 per assignment                                  | < 0.5 ms                | Runs once per experiment per request.                            |

The kernel's `convert_kernel.meta.json` must also report the same byte count as the file on disk.

The two `dist/core` rows cover the modules reachable from the root, `./core` and `./react` entries. The opt-in
subpath modules (`review-proof`, `onsite-survey`, `configurable-pack`, `quiz`), shipped only through `./review-proof`,
`./onsite-survey`, `./configurable` and `./quiz`, are left out of them and budgeted on their own row.

The SDK has a stricter gzip check of its own in `packages/sdk/test/browser-purity.test.ts` (21 KiB for `dist/core`,
11 KiB for `dist/react`, both without the opt-in modules, and 3 KiB for each opt-in module). Both must pass.

### WASM size goal

The target was 262,144 bytes (256 KiB). The committed kernel at `83e189f` is 785,666 bytes, three times that, so
a 256 KiB gate would fail every build. The gate holds the current size with a small margin instead, so the kernel
cannot grow unnoticed while size work happens. Lower `BUDGETS.wasmBytes` as the kernel shrinks.

## Workloads

- **Rules:** 50 rules spread over subtotal, product, collection, tag, country, line-count, customer-tag,
  line-attribute, UTM and nested-group conditions, with static-variant, collection-filter, co-purchase and
  variant-upgrade actions. The cart has 10 lines; the context has a 40-item catalog and 30 co-purchase edges.
  `maxResults` is 100 so a full result list never lets the engine skip the remaining rules. 43 of the 50 rules
  match. 200 warmup evaluations, then 1,000 timed. The script checks that WASM and TypeScript match the same
  rules and that the WASM kernel never fell back to TypeScript.
- **Bucketing:** `assignExperimentBucket` on a running 45/45/10 experiment with a holdout, with a distinct session
  token per call. 1,000 warmup, then 10,000 timed. Every assignment must succeed.

Each sample is timed with `performance.now()` around one call. p99 is the nearest-rank percentile. The maximum is
reported in `--json` but not gated, because a single garbage-collection pause can exceed it.

## Last measurement

Measured on the Wave 4B integration tree before commit (base `83e189f`, tree dirty with these changes),
2026-12-23T20:43:06Z. Apple M6, 12 logical CPUs, 32 GiB, darwin 27.3.0 arm64, Node v26.15.0, V8 14.6.202.34-node.58.
The WASM was built with `build-wasm.sh --native`; the canonical x86_64 Linux Docker build may differ in size.

| Check                                    | Measured      | Budget        | p50       | p95       | Result |
| ---------------------------------------- | ------------- | ------------- | --------- | --------- | ------ |
| convert_kernel.wasm size                 | 808,779 bytes | 819,200 bytes |           |           | pass   |
| SDK core ESM (raw)                       | 63,748 bytes  | 71,680 bytes  |           |           | pass   |
| SDK core ESM (gzip -9, per module)       | 20,693 bytes  | 23,552 bytes  |           |           | pass   |
| SDK opt-in subpath ESM (gzip -9, summed) | 7,214 bytes   | 8,192 bytes   |           |           | pass   |
| Rules engine p99 (TypeScript)            | 0.1058 ms     | 2.0 ms        | 0.0322 ms | 0.0660 ms | pass   |
| Rules engine p99 (WASM kernel)           | 0.6968 ms     | 2.0 ms        | 0.3196 ms | 0.4282 ms | pass   |
| Experiment HMAC bucketing p99            | 0.0055 ms     | 0.5 ms        | 0.0033 ms | 0.0045 ms | pass   |

## Reviews social proof

`packages/host/src/reviews-client.ts` adds no checkout latency beyond its deadline. Each lookup, all batches
included, settles within `timeoutMs` (150 ms by default, and never more), and a timeout, HTTP error, malformed body
or network error returns no proof for the affected products only. Batches that finished before the deadline are
still returned and cached. Cached results, including products with no reviews,
are served for 60 seconds.
