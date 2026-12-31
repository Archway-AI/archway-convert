# Shopify Plus deployment

**Shopify Plus deployment checklist.** Before going live on a production store, run the Plus development store acceptance steps below. All four
extensions now have Shopify 2026-10 runtime bindings in source:

- `shopify-checkout-ui` renders with Polaris web components (`s-stack`,
  `s-banner`, `s-choice-list` and the rest) from the global `shopify` object
  and calls the API with Shopify's checkout session token
  (`src/shopify-runtime.ts`).
- `shopify-post-purchase` ships its worker entry at `src/index.ts`, the path
  Shopify CLI discovers for `checkout_post_purchase` (`src/index.{js,jsx,ts,tsx}`).
  Loading it registers both targets through Shopify's `extend` and it also
  exports them as `shouldRenderHandler` and `renderHandler`. The pure
  controller and API client live in `src/controller.ts`. It calls the API
  with the signed `inputData.token` as a bearer token and shows the buyer
  Shopify's calculated `totalOutstandingSet.presentmentMoney`, never the
  pre-tax offer price.
- `shopify-discounts` and `shopify-cart-transform` build `wasm32-wasip1`
  kernels that export the three Shopify symbols (`cartLinesDiscountsGenerateRun`,
  `cartDeliveryOptionsDiscountsGenerateRun` and `runCartTransform`) as
  `() -> ()` stdin/stdout entry points, under the 256 KiB budget.

All four extensions build with Shopify CLI 5.2.2 `shopify app build`. Two
layout rules keep it that way, and `scripts/check-shopify-app.mjs` enforces both:

- The Rust functions keep their TypeScript reference adapter at
  `src/reference.ts`. Shopify CLI treats any function with `src/index.{ts,js}`
  as a JavaScript function and ignores `[extensions.build]`, so
  `src/index.{ts,tsx,js,jsx}` is forbidden in `shopify-discounts` and
  `shopify-cart-transform`.
- `shopify-checkout-ui` pins `@shopify/ui-extensions` to an exact `2026.10.x`
  release, which Shopify CLI resolves for each checkout target during the build.

The standalone API composes OAuth, compliance and uninstall handlers through
`createShopifyRuntimeAdapters` (`apps/api/src/runtime/shopify.ts`). It verifies
Shopify session tokens on the extension routes, bound to the tenant's active
Shopify connection. Checkout UI and customer account tokens may omit `iss`, as
Shopify documents; a present `iss` must be the `dest` shop. Every extension
route response, early errors included, is `Cache-Control: private, no-store`. It reconciles discounts and the cart transform through an
Admin GraphQL `HostFunctionAdminPort` (`createShopifyFunctionsReconciler` in
`packages/host`). It lists automatic app discounts with Shopify's documented
`method:automatic discount_type:app` search and starts a `SCHEDULED` Convert
discount now when it must be live or expired. `node scripts/check-shopify-app.mjs --check-readiness` and
`--dev-config shopify.app.dev.toml` check all of this before deployment.

None of it has run against Shopify yet. The kernels pass a host shaped like
`function-runner` and Node 24 `node:wasi`; the extension bindings and Admin
calls pass unit tests against fakes. Stop before production release until
`shopify app deploy --no-release`, Shopify's hosted `function-runner` and the
Plus development store acceptance checklist below all pass.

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
node scripts/check-shopify-app.mjs --check-readiness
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
GraphQL selection syntax and source exports. With `--check-readiness` it also
requires the runtime bindings (`runCheckoutExtension`, `runThankYouExtension`,
`runOrderStatusExtension`, `createShopifySessionClient`,
`registerPostPurchaseExtension`, `createShopifyPostPurchaseClient`,
`mapShopifyPostPurchaseInput`), the Admin reconciler
(`createShopifyFunctionAdminPort`, `createShopifyFunctionsReconciler`), session
token verification (`verifyShopifyCheckoutSessionToken`), the runtime adapters
(`createShopifyRuntimeAdapters`) and the same six scopes in `shopify.app.toml`,
`SHOPIFY_REQUIRED_SCOPES` and this document. The last check also requires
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

`product.id` is read by the TypeScript extension (`extensions/shopify-discounts/src/reference.ts`)
for product filters and `per_product` grouping. Rules that never inspect it, such
as an unfiltered `variantIds` bundle, accept a blank `product.id` in TypeScript,
whereas Rust rejects any blank supplied `product.id` uniformly and the whole run
fails closed. Real Shopify product IDs are never blank.

Still required before a live Plus deployment:

- Qualify the binaries on a Plus development store: `shopify app build`,
  `shopify app deploy --no-release` and Shopify's hosted runner, with
  representative carts. The local hosts reproduce `function-runner`'s documented
  WASI contract, not the hosted service or the GraphQL schema.
- Load the checkout UI and post-purchase bindings in a real checkout and
  confirm Shopify's session tokens, sandbox origin and Remote UI components
  behave as the fakes assume.
- The Node builds still produce `dist/index.js`, which uses Node hashing.

## Configure a development app

1. In an isolated release workspace, copy `shopify.app.toml` to
   `shopify.app.dev.toml`. Keep the copy out of Git. Set the development
   client ID, registered handle and HTTPS origin in the copy. Register the
   exact redirect `/v1/host/oauth/callback` on that origin. The checked-in
   empty ID is intentional. [Select the named configuration](https://shopify.dev/docs/api/shopify-cli/app/app-config-use)
   with `shopify app config use dev` and confirm the app identity with
   `shopify app info`. Preserve CLI-generated extension UIDs per app.
   Check the copy before using it:

   ```sh
   node scripts/check-shopify-app.mjs --check-readiness --dev-config shopify.app.dev.toml
   ```

   The copy must keep the checked-in scopes, webhooks, `build` and `pos`
   tables exactly. Its `client_id` must be a real ID (not empty,
   `REPLACE_ME` or `fixture-only`), its `application_url` an `https://`
   origin outside `example.com`, and its only redirect URL that origin plus
   `/v1/host/oauth/callback`. Credential fields are refused.

2. Inject server values through the deployment secret manager. The
   standalone API reads `SHOPIFY_API_KEY` (the app client ID),
   `SHOPIFY_APP_SECRET` (at least 32 bytes in production) and
   `SHOPIFY_APP_ORIGIN` (an `https:` origin), plus optional
   `SHOPIFY_API_VERSION` (only `2026-10`, the version host-kit sends; any other
   value is refused at startup) and `SHOPIFY_SCOPES` (default
   `read_products,read_orders,write_orders,read_discounts,write_discounts,write_cart_transforms`;
   an explicit list must include all six). Set all of them or none. They
   become `shopifyApiKey` and `shopifyAppSecret`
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

1. Confirm the bindings load. Each checkout UI target's default export
   (`runCheckoutExtension`, `runThankYouExtension`, `runOrderStatusExtension`)
   reads `tenant_id` (a UUID) and `slot` (lowercase letters, digits, `_` and
   `-`) from the extension settings and renders nothing when either is missing
   or malformed. The API origin is not a merchant setting: Shopify CLI inlines
   `ARCHWAY_CONVERT_API_BASE_URL` at build time, exactly as for post-purchase,
   and the extension renders nothing unless it is an `https:` origin on a
   public DNS name (no credentials, IP literal, `localhost`, `.local` or
   `.internal` host). `node scripts/check-shopify-app.mjs` fails if an
   `api_base_url` settings field returns to the TOML. Every
   request carries a fresh `shopify.sessionToken.get()` token as
   `Authorization: Bearer`. The API accepts it only for a tenant whose active
   Shopify connection is the token's shop. Because Shopify's extension worker
   origins can change, the extension routes answer with the
   [required CORS headers](https://shopify.dev/docs/apps/build/checkout/capabilities#required-cors-headers)
   `Access-Control-Allow-Origin: *` and never
   `Access-Control-Allow-Credentials`; the bearer token, not the origin or a
   cookie, authenticates each call. For post-purchase, the TOML maps both
   targets to `./src/index.ts` (`shouldRenderHandler` and `renderHandler`).
   Loading that module in the worker calls `bootPostPurchaseWorker()`, which
   registers both
   [post-purchase extension points](https://shopify.dev/docs/apps/build/checkout/product-offers/build-a-post-purchase-offer)
   with `globalThis.shopify.extend` (`self.shopify.extend`, where Shopify's
   live worker and `@shopify/post-purchase-ui-extensions` expose it), falling
   back to a top-level `globalThis.extend`. Each request has a 2500 ms budget
   inside the worker (`SHOPIFY_WORKER_NETWORK_TIMEOUT_MS`; `ShouldRender` has
   about 3 s), so a slow mobile connection, CORS preflight and catalog lookup
   do not silently drop the page. A `checkout_post_purchase` extension has no
   merchant settings, so one bundle serves every installed shop. Set
   `ARCHWAY_CONVERT_API_BASE_URL` in the app's `.env` or environment before
   `shopify app build`; Shopify CLI inlines it into the bundle. With no
   `tenantId`, the API resolves the tenant from `input_data.shop.domain` in
   Shopify's signed input token and serves only when exactly one active
   Shopify tenant has an active connection to that shop. That path requires
   the token's
   [documented claims](https://shopify.dev/docs/api/checkout-extensions/post-purchase/jwt-specification)
   exactly: `iss: "shopify"` and `sub` equal to the purchase `referenceId`.
   A request that names `tenantId` keeps the legacy leniency (`iss` omitted,
   `"shopify"`, the API key or the shop URL; `sub` omitted or the
   `referenceId`). Either way the token is verified before any
   `X-Archway-Tenant-Id` comparison or database read, so a bad token on an
   otherwise valid request is `401 invalid_session_token`. A request missing
   `referenceId` or with an invalid `body.tenantId` is rejected first with
   `400 invalid_request`, before token verification. The lookup is
   `convert.resolve_active_shopify_tenant`, created by migration `0012` as
   `SECURITY DEFINER` with `SET row_security = off`. Migration `0012`
   creates it owned by the migration role, so apply `0012` with a
   `SUPERUSER` or `BYPASSRLS` role: it refuses any other role (`42501`), and
   an owner that later loses `BYPASSRLS` makes the lookup fail with an RLS
   error rather than silently resolve no shop. Since migration `0015` only
   the `NOLOGIN` role `convert_shop_lookup` may call it, so grant that role
   to the API's database login. Migration `0015` then moves ownership of
   this lookup and `convert.is_shopify_shop_claimed_by_other_tenant`, by
   migration role:
   - A `SUPERUSER` creates `convert_shop_lookup_owner`, a
     `NOLOGIN NOSUPERUSER BYPASSRLS` role that can read only
     `convert.tenants` and `convert.host_connections`, and hands both
     functions to it.
   - A role holding `SET` on a pre-provisioned `NOSUPERUSER BYPASSRLS`
     `convert_shop_lookup_owner` hands both to it. Grant that with:

     ```sql
     GRANT convert_shop_lookup_owner TO migration_role WITH SET TRUE;
     ```

     PostgreSQL 16 and later need `SET`, not just membership, for
     `ALTER FUNCTION ... OWNER TO`. A role that has neither `SET` nor its own
     `BYPASSRLS`, such as one granted `WITH SET FALSE`, is refused.

   - A `NOSUPERUSER` migration role with its own `BYPASSRLS` attribute and no
     `SET` on `convert_shop_lookup_owner` keeps ownership of both lookups
     itself. They still read through `FORCE ROW LEVEL SECURITY`.
   - Any other role is refused with `42501` before `0015` changes anything.

   Migration `0016_post_purchase_retention.sql` adds
   `convert.purge_expired_post_purchase_rows`, the cross-tenant post-purchase
   retention purge. It is also `SECURITY DEFINER` with
   `SET row_security = off`, and its ownership follows the same rules:
   - Before any other change, `0016` validates an existing
     `convert_retention_owner` for every migration role, a `SUPERUSER`
     included: one that can log in, is a superuser or lacks `BYPASSRLS` is
     refused with `42501`. `0016` never alters an existing role's attributes.
   - A `SUPERUSER` creates `convert_retention_owner` only when it is absent,
     as a `NOLOGIN NOSUPERUSER BYPASSRLS` role without `TEMP` that can only
     read and delete `convert.post_purchase_funnel_state` and
     `convert.post_purchase_changeset_ledger`, and hands the purge to it.
   - A role holding `SET` on a pre-provisioned `convert_retention_owner`
     hands the purge to it. Provision that role before `0016` runs, as a
     dedicated role used for nothing else:

     ```sql
     CREATE ROLE convert_retention_owner NOLOGIN NOSUPERUSER BYPASSRLS NOREPLICATION;
     GRANT USAGE ON SCHEMA convert TO convert_retention_owner;
     GRANT SELECT, DELETE ON convert.post_purchase_funnel_state,
       convert.post_purchase_changeset_ledger TO convert_retention_owner;
     GRANT convert_retention_owner TO migration_role WITH SET TRUE;
     ```

     It must be `NOLOGIN`, `NOSUPERUSER` and `BYPASSRLS`. Migration `0016`
     refuses with `42501`, before it changes anything, a pre-provisioned
     `convert_retention_owner` that can log in, is a superuser or lacks
     `BYPASSRLS`, whichever role runs the migration. It needs only
     `USAGE` on schema `convert` and `SELECT` and `DELETE` on the two
     post-purchase tables; `0016` grants those again and revokes `TEMP`. Never
     grant it `UPDATE`, `INSERT` or any other table.

   - A `NOSUPERUSER` migration role with its own `BYPASSRLS` attribute and no
     `SET` on `convert_retention_owner` keeps ownership of the purge.
   - Any other role, including one granted `WITH SET FALSE`, is refused with
     `42501` before `0016` changes anything.

   The purge deletes whole purchases only. It tries the shared tenant
   post-purchase lock and then the per-purchase lock, and never waits: a
   tenant under `shop/redact` and a purchase whose lock is held are skipped.
   It refuses a cutoff less than 24 elapsed hours old.
   Migration `0016` also replaces `convert.link_post_purchase_orders` and
   `convert.redact_customer_orders` (same signatures, owner and grants) so
   that both take the tenant row, the shared tenant lock and then the lock of
   each purchase they touch, including one `customers/redact` matches only by
   order ID with no receipt. `convert_app` has no `EXECUTE` on
   `convert.lock_post_purchase_references`: `shop/redact` takes one exclusive
   tenant lock instead. See the lock order in
   [deployment.md](deployment.md).

   Only `convert_workflow_worker` may execute the purge; `PUBLIC` and
   `convert_app` may not. Migration `0016` grants it `EXECUTE` and `USAGE` on
   schema `convert`, so a worker login that already holds
   `convert_workflow_worker` needs no new grant.

   A `__ARCHWAY_CONVERT_POST_PURCHASE_CONFIG__` global
   (`{ apiBaseUrl, tenantId?, funnelKey? }`) or a per-call
   `inputData.extension.config` may add a `tenantId` and `funnelKey`, but when
   a build-time origin is set it may not name a different one: such a config
   declines. A present but invalid config never falls back. Without a valid `https:` config the
   extension declines to render. A changeset Shopify cannot price in the
   buyer's presentment currency also ends the offer without acceptance. Verify
   the
   [post-purchase configuration](https://shopify.dev/docs/api/checkout-extensions/post-purchase/configuration)
   against the selected CLI. Wire `createShopifyRuntimeAdapters` into
   `bootConvertApiServer(env, adapters)` with production stores for token
   custody, OAuth state, webhook deliveries and replays.

2. Run `shopify app build` and `shopify app dev` against the development store.
   Resolve schema errors and verify all four extensions load. Confirm the
   HTTPS API receives requests since automatic URL updates are disabled.
   After approval, [stage a version](https://shopify.dev/docs/apps/launch/deployment/deploy-app-versions)
   with `shopify app deploy --no-release`. Review the app ID, scopes, extension
   UIDs and webhook changes. Plain `shopify app deploy` builds and releases
   immediately. Use it only for an approved release. Deploy the API separately.
   Two Shopify CLI `5.2.2` details, verified live:
   - With `-c <env>` (for example `shopify app deploy -c dev`), the CLI loads
     `.env.<env>` (`.env.dev`), not `.env`, for the
     `process.env.ARCHWAY_CONVERT_API_BASE_URL` it inlines. Set the origin
     there, or the bundle ships without one and declines to render.
   - Shopify rejects a `checkout_post_purchase` upload containing more than
     one script. Before deploying, make sure
     `extensions/shopify-post-purchase/dist` holds only the CLI's bundled
     `dist/convert-post-purchase.js`, with no stray `tsc` output beside it.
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
- [ ] Accept a test offer. Check the shown amount matches Shopify's
      calculated charge, including tax, shipping and presentment currency.
      Verify `POST /v1/post-purchase/sign-changeset` returns a signed token
      for the bearer token alone and refuses a different body `shopifyToken`,
      and that Shopify applies the change once. Exercise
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
