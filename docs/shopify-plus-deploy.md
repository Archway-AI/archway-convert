# Shopify Plus deployment

**Release blocked at this revision.** The template describes four source adapters.
The kernel builds lack Shopify Function entry points. Checkout needs Shopify UI
bindings, and post-purchase needs worker registration. The standalone API also
needs OAuth, compliance and uninstall handlers and an Admin API reconciliation
integration. Stop before deployment until each gate below passes.

## Build locally

Use Node 24.11+, pnpm 10, the pinned Rust toolchain and Shopify CLI 3.x with
support for API 2026-10. Use a Plus development store with test payments,
an authorized development app, and a separately hosted HTTPS Convert API
with a migrated database and healthy `/ready`. Confirm access to protected
order data, extension network access and post-purchase eligibility.

Run from the repository root in a clean build workspace.

```sh
set -eu
rustup target add wasm32-unknown-unknown
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm --filter "./extensions/*" test
node scripts/check-shopify-app.mjs
pnpm boundaries:check

for feature in discounts cart-transform; do
  (
    cd "extensions/shopify-$feature"
    cargo build --locked -p convert-kernel --release --target wasm32-unknown-unknown \
      --target-dir target --no-default-features --features "$feature"
    file=target/wasm32-unknown-unknown/release/convert_kernel.wasm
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
each binary to be strictly under 256 KiB and export its declared functions.
It currently fails because the kernels expose `eval_discounts_json` and
`eval_cart_transform_json`. The Node builds produce `dist/index.js`.
Supply Shopify-compatible input/output adapters, replace Node loading and
hashing, and update the build commands, paths and contract together.
Test the final binaries with Shopify's runner and representative carts.
Size and export checks alone cannot validate the ABI or GraphQL schema.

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
