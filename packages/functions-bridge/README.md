# Merchant discount functions

Pass `profileDiscountRules(profile.blocks)` to
`compileDiscountRulesToFunctionManifest`. The profile adapter reads enabled
progress-bar discounts, gifts and free shipping tiers.
The profile schema has no BXGY or bundle fields. Append those typed rules to
the compiler input before compilation. Rule keys must be unique, identifiers
must not carry surrounding whitespace and every rule names its currency.

Rule shapes follow `convert-kernel` (`crates/convert-kernel/src/discounts.rs`):

- `free_shipping` uses `thresholdCents` and accepts an optional `message`.
- `tiered_spend`: percent or fixed tiers by `thresholdCents`. Tiers are sorted
  before the manifest digest is computed.
- `free_gwp`: `thresholdCents`, `giftVariantId`, `quantity` (default 1) and
  optional `customAttributes`. Only missing gift units are auto-added.
- `bxgy`: `buyQuantity`, `getQuantity`, `discountPercent`, optional
  `buyFilter`/`getFilter` (`requiredTag`, `requiredCollectionId`, `productIds`)
  and `maxUsesPerOrder`. Buy units are reserved before the cheapest get units.
- `bundle`: either a fixed-price N-item bundle (`quantity`, `fixedPriceCents`,
  filters, `maxUsesPerOrder`) or a distinct-variant percentage bundle
  (`variantIds`, `discountPercent`).

Use `parseFunctionManifest` after JSON transport. The digest detects changes
to the validated payload and target. Authenticate the manifest source separately.

## Evaluation

`evaluateDiscounts` runs gift rules first, then the rest in manifest order.
Gift units that a rule fully discounts are removed before later rules, so a gift
never counts toward a spend threshold or absorbs another discount. Awards stack
up to each line's subtotal. Both targets return the same cents.

Every rule accepts `excludedVariantIds`, `excludedTags`, and the legacy
`excludedTag`. A match removes a line from spend and discount allocation.
Set `enabled: false` to suppress a rule.

The default evaluator loads the packaged Rust kernel in strict WASM mode.
Only decimal percentages and distinct-variant percentage bundles use the
TypeScript implementation because the Rust ABI has no representation for them.
A WASM failure never switches evaluators. Pass `wasmDiscount` for Rust-only
execution or `evaluateKernelDiscount` for explicit reference comparisons.

- For `commerce_wasm`, pass `commerceInput(manifest, cart)` to
  `runCommerceFunction`. It returns `totalDiscountCents`, one allocation per
  line with its messages, and `autoAddGifts`. Shipping manifests also return
  `freeShippingUnlocked`.
- For `shopify_function`, `runShopifyFunction(manifest, cart)` returns a
  Discount Function `cart.lines.discounts.generate.run` result (API 2026-10).
  Product candidates preserve exact allocated cents. A tier with
  `discountClass: "order"` and no exclusions contributes to a single fixed
  `orderDiscountsAdd` award. Filtered tiers always target eligible lines.
  The storefront must add a gift before a discount can target it.
- `runShopifyDeliveryFunction(manifest, cart, deliveryGroupIds)` emits one
  100% delivery candidate for all groups when shipping unlocks. The first
  qualifying shipping rule supplies the message.
- `formatCommerceFunctionOutput` and `formatShopifyFunctionOutput` also accept
  kernel output directly.

Amounts are integer minor units of the cart currency. `formatMinorUnits` uses
the ISO-4217 digits for that currency (`JPY` 0, `USD` 2, `KWD` 3) and rejects
unknown codes. Both adapters require a cart subtotal equal to the sum of line
totals. Neither adapter deploys or invokes a remote function.

## Shopify reconciliation

Pass the full desired set of Shopify manifests and only this shop's managed
automatic discounts to `planShopifyDiscountSync`. The planner validates all
inputs before returning a plan. It splits rules by key, defaults omitted
`combinesWith` flags to false, and expires removed, disabled or duplicate
active and scheduled nodes. It performs no remote writes. The caller owns
application and verification of the plan.
