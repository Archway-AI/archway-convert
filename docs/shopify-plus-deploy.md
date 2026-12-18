# Shopify Plus deployment

**Release blocked at this revision.** The template describes four source adapters.
The discounts and cart-transform kernel builds are `wasm32-wasip1` modules that
export the three Shopify symbols (`cartLinesDiscountsGenerateRun`,
`cartDeliveryOptionsDiscountsGenerateRun` and `runCartTransform`) as `() -> ()`
stdin/stdout entry points and stay under the 256 KiB budget. They pass a host
shaped like Shopify's `function-runner` and Node 24 `node:wasi`, but nobody has
run them on a Plus development store. Checkout needs Shopify UI bindings, and
post-purchase needs worker registration. The standalone API also needs OAuth,
compliance and uninstall handlers and an Admin API reconciliation integration.
Stop before deployment until each gate below passes.

## Build locally

Use Node 24.11+, pnpm 10, the pinned Rust toolchain and Shopify CLI 3.x with
support for API 2026-10. Use a Plus development store with test payments,
an authorized development app, and a separately hosted HTTPS Convert API
with a migrated database and healthy `/ready`. Confirm access to protected
order data, extension network access and post-purchase eligibility.

Run from the repository root in a clean build workspace.

```sh
set -eu
# Function builds use wasm32-wasip1; the default rules-engine kernel keeps wasm32-unknown-unknown.
rustup target add wasm32-wasip1 wasm32-unknown-unknown
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter "./extensions/*" test
node scripts/check-shopify-app.mjs
pnpm boundaries:check

for feature in discounts cart-transform; do
  (
    cd "extensions/shopify-$feature"
    cargo build --locked -p convert-kernel --release --target wasm32-wasip1 \
      --target-dir target --no-default-features --features "$feature"
    file=target/wasm32-wasip1/release/convert_kernel.wasm
    wc -c "$file"
    test "$(wc -c < "$file")" -lt 262144
  )
done
node scripts/check-shopify-app.mjs --check-wasm
```

Each extension has its own target directory to prevent one build overwriting
the other. The crate's `build-wasm.sh` packages the default features for the
rules engine. Keep that separate from these builds.

The first check validates the checked-in TOML subset, target mappings,
GraphQL selection syntax and source exports. The last check also requires
each binary to be strictly under 256 KiB, to import only
`wasi_snapshot_preview1` functions (as `Shopify/function-runner`'s module
validation requires; any `shopify_function_v*` or unknown module is rejected),
and to export `memory` and every declared function. It then executes both
copied binaries as `function-runner` does: an in-memory WASI host feeds stdin,
captures stdout and calls the export as `() -> ()` **without** `_initialize` or
`_start`. Every vector runs twice, once with whole reads and writes and once with
`fd_read` capped at 17 bytes and `fd_write` at 13 bytes per call. The vectors are
unreadable and empty stdin, a golden discount with a noncanonical float
(`10.000002` spelled `10.00000200000000065`), free shipping, tiers missing their
reward (which must not trap), a golden `line_update`, and a `maxBundlesPerOrder`
of 2001 (which must be rejected). It also checks that `fd_read` failing with `EIO`
or stdin over 4 MiB yields `{"operations":[]}`, and that a failing `fd_write` does
not hang. Each golden vector is run once more under Node 24's real `node:wasi`
(`preview1`) with temporary stdin/stdout files. Node calls the module's
`_initialize` export, which `function-runner` does not, so both paths are covered.
CI runs the same builds, clippy for both isolated targets and `--check-wasm`
in the `rust-wasm` job.

## What the WASM exports prove

`crates/convert-kernel/src/shopify_abi.rs` implements the Shopify 2026-10
GraphQL JSON adapters natively. `crates/convert-kernel/src/wasi.rs` exposes them
on `wasm32-wasip1` as `() -> ()` exports, which read the whole function input
JSON from fd 0 (8 KiB chunks, 4 MiB cap) and write the output JSON to fd 1, looping
over partial reads and writes. It declares only `fd_read` and `fd_write` itself
with `#[link(wasm_import_module = "wasi_snapshot_preview1")]`, so it needs no
libc stdio state. Every endpoint fails closed to `{"operations":[]}` on malformed
JSON, an empty input, a read error, oversized input, a bad digest or any invalid
cart. The pointer/length exports (`alloc`, `dealloc`, nine endpoints) exist only
in the `wasm32-unknown-unknown` default kernel, `packages/rules-engine/wasm/convert_kernel.wasm`.
Both isolated builds keep `serde_json/float_roundtrip` on, exactly like the full
kernel, so a percentage parses to the same double as in JavaScript however it is
spelled. The measured `wasm32-wasip1` builds are 212,826 bytes (`discounts`) and
181,827 bytes (`cart-transform`), against a limit of 262,144. Re-measure both after any Rust change.

Their WASI imports are `fd_read`, `fd_write`, `environ_get`, `environ_sizes_get`,
`clock_time_get` and `proc_exit`, all from `wasi_snapshot_preview1`. The last four
come from the Rust standard library and libc startup rather than this crate, and
the guest does not depend on them when `_initialize` is not called. Both builds
also export `_initialize`. `function-runner` provides a full WASI context, so they
link, but this is not a zero-clock, zero-environment import set.

Integral JSON numbers (`10.0`, `1e1`, `-0.0`) are re-typed as integers before
validation and digesting, as `JSON.parse` does. Strings must be well-formed
Unicode scalar values on both sides: Rust's JSON parser rejects lone surrogates
and the TypeScript schemas reject them with `String.prototype.isWellFormed`.

The extension tests load the checked-in `packages/rules-engine/wasm/convert_kernel.wasm`
and compare its output with the TypeScript reference for USD, JPY and KWD carts,
shuffled object keys, tampered manifests, fractional percentages, order-class
tiers, post-discount delivery totals, `CustomProduct` lines and malformed input.
Rust unit tests cover SHA-256 vectors, currency digits and golden vectors
produced by the TypeScript compilers.

Rule and validation parity: every rule type, including `variantIds` bundles, runs
natively, and manifest validation repeats the Zod schemas (strict per-type key
sets, identifier and currency checks, tier ordering and ranges, `combinesWith` and
filter shapes). Cart transform checks `currencyCode`, `attributeKey`, attribute
entries and tag collection per rule type. Cross-type fields such as `message` on
`tiered_spend` are rejected even when the digest matches.

Currency digits. Rust and TypeScript share one 165-code ISO 4217 Table A.1
table (0 digits for `BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF
XOF XPF`, 3 for `BHD IQD JOD KWD LYD OMR TND`, 4 for `CLF UYW`, otherwise 2). The
TypeScript `currencyDigits` no longer asks `Intl`, whose display digits differ for
codes such as `AFN`, `ALL`, `COP`, `HUF` and `IDR`. Tests compare both tables code
by code and check `IDR` "10" against a 500-minor-unit threshold. Any other code
fails closed.

Whitespace in identifiers follows ECMAScript `trim` everywhere: the shared
evaluator (`crate::blank`), the Shopify ABI adapter and the TypeScript reference
all treat the byte order mark (U+FEFF) as blank and NEXT LINE (U+0085) as a
usable character. Lone UTF-16 surrogates in line, variant, product, collection,
tag and delivery group identifiers are rejected on both sides.

`product.id` is read by the TypeScript extension (`extensions/shopify-discounts/src/index.ts`)
for product filters and `per_product` grouping. Rules that never inspect it, such
as an unfiltered `variantIds` bundle, accept a blank `product.id` in TypeScript,
whereas Rust rejects any blank supplied `product.id` uniformly and the whole run
fails closed. Real Shopify product IDs are never blank.

Still required before a live Plus deployment:

- Qualify the binaries on a Plus development store: `shopify app build`,
  `shopify app deploy --no-release` and Shopify's hosted runner, with
  representative carts. The local hosts reproduce `function-runner`'s documented
  WASI contract, not the hosted service or the GraphQL schema.
- Bind the checkout UI and post-purchase extensions as described below.
- The Node builds still produce `dist/index.js`, which uses Node hashing.

## Configure a development app

1. In an isolated release workspace, copy `shopify.app.toml` to
   `shopify.app.dev.toml`. Keep the copy out of Git. Set the development
   client ID, registered handle and HTTPS origin in the copy. Register the
   exact redirect `/v1/host/oauth/callback` on that origin. The checked-in
   empty ID is intentional. [Select the named configuration](https://shopify.dev/docs/api/shopify-cli/app/app-config-use)
   with `shopify app config use dev` and confirm the app identity with
   `shopify app info`. Preserve CLI-generated extension UIDs per app.
2. Inject server values through the deployment secret manager. Map the
   app client ID to `shopifyApiKey` and the app secret to `shopifyAppSecret`
   for Shopify token verification and HS256 changeset signing. Configure
   webhook verification with that app's secret. Supply a separate
   `postPurchaseSigningKey` for offer integrity and tenant provider keys for
   signed API requests. These are server dependency names. Keep offline
   access tokens tenant-scoped. Never put credentials in TOML, UI settings,
   browser bundles or Git.
3. Verify installation and OAuth state, callback signature and shop binding.
   Confirm the granted scopes against this list.

| Scope                   | Operation                                                         |
| ----------------------- | ----------------------------------------------------------------- |
| `read_products`         | Resolve offer variants and product metadata.                      |
| `read_orders`           | Receive order creation events and re-read orders for attribution. |
| `write_orders`          | Write Thank-You survey responses to order metafields.             |
| `read_discounts`        | Compare existing DiscountNodes with the desired profile.          |
| `write_discounts`       | Create and update app discounts and their configuration.          |
| `write_cart_transforms` | Register and configure CartTransform bundle logic.                |

## Validate, release and activate

1. Bind the checkout controllers to Shopify rendering and session APIs.
   Map `api_base_url`, `tenant_id` and `slot` to the HTTPS client and render
   request. Authenticate through a trusted server adapter. The controllers
   require injected dependencies. Register `handleShouldRender` and
   `createPostPurchaseController` through Shopify's
   [post-purchase extension points](https://shopify.dev/docs/apps/build/checkout/product-offers/build-a-post-purchase-offer).
   TOML mappings alone cannot register callbacks. Verify the
   [post-purchase configuration](https://shopify.dev/docs/api/checkout-extensions/post-purchase/configuration)
   against the selected CLI.
2. Run `shopify app build` and `shopify app dev` against the development store.
   Resolve schema errors and verify all four extensions load. Confirm the
   HTTPS API receives requests since automatic URL updates are disabled.
   After approval, [stage a version](https://shopify.dev/docs/apps/launch/deployment/deploy-app-versions)
   with `shopify app deploy --no-release`. Review the app ID, scopes, extension
   UIDs and webhook changes. Plain `shopify app deploy` builds and releases
   immediately. Use it only for an approved release. Deploy the API separately.
3. In Settings → Checkout, customize the test checkout profile. Add the
   checkout block (`purchase.checkout.block.render`), Thank You block
   (`purchase.thank-you.block.render`, formerly labeled
   `purchase.checkout.thank-you.block.render` in this repository) and
   [Order Status block](https://shopify.dev/docs/apps/build/customer-accounts/inline-extensions)
   (`customer-account.order-status.block.render`, formerly labeled
   `purchase.order-status.block.render` in this repository). Configure each
   slot and save. Select the app in the post-purchase page settings.
4. With a tenant-authorized admin session, run `POST /v1/config/plan`, then
   `PUT /v1/config/apply` with `tenantId`, `profile` and the current
   `expectedVersion`. Verify in Shopify Admin that the intended DiscountNodes
   and CartTransform exist with the correct function handles and
   `$app:convert` metafields (`function-configuration` and
   `cart-transform-configuration`). Repeat with the current version and
   confirm no duplicates. A profile write alone proves only local persistence.

## Plus development store acceptance

- [ ] Place a synthetic order with an eligible bundle and discount. Check
      line totals, delivery discounts and the checkout experiment allocation.
- [ ] Confirm a signed `ORDERS_CREATE` (`orders/create`) delivery to
      `/v1/webhooks/shopify`, one order receipt and correct tenant attribution.
      Replay the event and verify attribution stays unchanged.
- [ ] Accept a test offer. Verify `POST /v1/post-purchase/sign-changeset`
      returns a signed token and Shopify applies the change once. Exercise
      decline and expiry without charging the buyer.
- [ ] Submit the Thank-You survey, verify its response and read back the order
      metafield after required approvals. Check Order Status rendering.
- [ ] Send signed synthetic `customers/data_request`, `customers/redact`,
      `shop/redact` and `app/uninstalled` deliveries to the same endpoint.
      Verify tenant-specific handling, replay safety and invalid HMAC rejection.
      Acknowledgment without processing fails this gate. Use disposable data.

Record the version, profile digest and test evidence. On regression disable
affected blocks and offers, restore the prior app version in the Dev Dashboard
and verify the previous profile and Shopify resources separately.
