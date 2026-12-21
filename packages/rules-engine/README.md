# Convert rules engine

Browser clients can import the TypeScript evaluator from
`@archwayai/convert-rules-engine/evaluator` and the experiment variant check from
`@archwayai/convert-rules-engine/experiment-variants`. Use the package root on Node 24.

```ts
import { evaluateRulesetWasm, loadConvertKernelWasm } from "@archwayai/convert-rules-engine";

const kernel = await loadConvertKernelWasm(undefined, "wasm");
const result = evaluateRulesetWasm(kernel, ruleset, context);
```

Reuse the loaded instance across calls. The first argument accepts trusted module
bytes or defaults to the bundled file. In `auto` mode an unavailable module
selects the TypeScript reference for rules and bucketing. Mode `wasm` fails on
load errors. Mode `ts` skips loading. No mode retries a failed kernel call.
Inspect `kernel.telemetry` for entries, successful responses and reference calls.
Keep bucket assignment and tenant secrets on the server.

## Metafields, inventory and widget copy

`product_metafield` tests the first matching namespace and key on each cart
line using the same operators and scopes as `line_attribute`. For
`inventory_level`, supply an inclusive `min`, `max` or both. Without
`variantIds`, the condition checks the cart lines. With IDs, each catalog
entry takes precedence over its cart line, even when inventory is unknown.
Unknown inventory fails the bounds check. Use `all_matching` to require
every item and at least one item.

`metafield_references` reads a single ID or a JSON array of IDs from matching
cart line metafields. Variant IDs can be offered without catalog entries.
For `referenceType: "product"`, supply the catalog to expand each product in
bestseller order. The action skips unavailable and in-cart variants by
default and counts distinct eligible variants toward its limit.

Use `copyOverride` on a product action for plain-text `heading`, `subheading`,
`ctaLabel` and `badge`. For example, `{{ metadata.category | Picks }}` uses
the fallback when the value is missing or blank. `{{ cart.currency }}` and
`{{ cart.item_count }}` insert the currency code and total quantity.
Substitutions run once. Each field is limited to 200 Unicode scalar values.
Render the result as text. Candidates carry their own action's copy, while
the first matched rule defining copy supplies the widget override even if
it emits no candidates. A matching `no_products` clears both.

## Discounts and lift

`evaluateDiscountsWasm(kernel, input)` evaluates one offer per call. Filters
select the lines that count toward qualification. Spend uses unit prices times
quantities. Percentage discounts round half up once, then allocate spare cents
by largest remainder and line ID. BXGY requires complete buy-plus-get groups.
Bundles select the cheapest units across complete groups. Gift variants do not
fund their own threshold. Existing gift units count toward the target quantity.
Only add the missing quantity returned in `autoAddGifts`. Monetary inputs and
outputs must fit JavaScript safe integers.

`computeExperimentLiftWasm(kernel, input)` compares each treatment to the same
control. Supply positive expected percentage weights summing to 100 or omit all
weights for equal allocation. Attach rate is accepts per order. Zero orders
give zero attach rate and AOV. Relative lift is null at zero control conversion.
Arm intervals use Wilson scores. Lift intervals use unpooled standard errors.
The two-sided z-test uses pooled proportions. The chi-square test uses all
arms. Both flags use p below 0.05. Optional order totals and squared revenue
are consistency checks. Discounts and lift require WASM.

## Rebuild and measure

Run these commands at the repository root. Commit the rebuilt module with Rust changes.

```sh
pnpm --filter @archwayai/convert-rules-engine run build:wasm
pnpm build
pnpm --filter @archwayai/convert-rules-engine test
cargo build --release --example latency
node crates/convert-kernel/benchmark.mjs
```

The benchmark checks 100 matches and 10 distinct candidates on each call.
It reports seven batch means in milliseconds as median, minimum and maximum.
Native timing includes parsing input JSON. WASM timing includes the JSON
round trip. TypeScript operates on in-memory objects.

## Host ABI

Version 1 has no imports. Allocate an input buffer with `alloc(len)`, write UTF-8
JSON, then call the endpoint with the pointer and byte count. Rules take
`{ruleset, context}`. The other endpoints take the corresponding TypeScript
input directly. The high 32 bits of the result give the output pointer and
the low 32 bits give its byte count. Refresh memory views after calls, copy
the JSON result, and free both buffers with `dealloc(ptr, len)`. A top-level
`error` string indicates rejection. Hosts measure elapsed time outside WASM.

## Evaluation context and experiments

Date windows compare the supplied `nowIso` to exclusive boundaries. Use a
calendar date in UTC or an ISO timestamp with seconds and a zone. Missing
or invalid times fail the condition. Scoped totals require each matching
line to satisfy all supplied filters. A matching `no_products` rule clears
candidates and stops evaluation without fallback. Candidate producers copy
`attributeBinding` through to the result.

Treatment win probabilities use independent uniform beta priors and
deterministic quadrature. Sample ratio mismatch and minimum exposure and
conversion counts determine `guardrailsPassed`. Compare the reported
probability to `minWinProbability` separately when making a decision.

`computeSampleSizeWasm(kernel, input)` plans a two-sided test for an increase
over `baselineRate`. Supply exactly one of `mdeRelative` or `mdeAbsolute`.
For a baseline of 0.10, a relative increase of 0.20 means an absolute increase
of 0.02. Weights specify the allocation ratio. The defaults are equal allocation,
0.05 significance and 0.80 power. Daily traffic covers both arms together.
