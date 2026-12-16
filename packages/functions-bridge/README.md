# Merchant discount functions

Pass `profileDiscountRules(profile.blocks)` to
`compileDiscountRulesToFunctionManifest`. The profile adapter reads enabled
progress-bar discounts and gifts. Shipping belongs to the shipping host.
The profile schema has no BXGY or bundle fields. Append those typed rules to
the compiler input before compilation. Rule keys must be unique, identifiers
must not carry surrounding whitespace and every rule names its currency.

Rule shapes follow `convert-kernel` (`crates/convert-kernel/src/discounts.rs`):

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

Each rule is evaluated by `evaluateKernelDiscount`, a TypeScript port of the
kernel that matches it on every cent, tie and error code. Remainders go to the
largest fractional share and ties break by ascending `lineId`. Units are
selected cheapest first. Pass a `convert_kernel.wasm` binding as the optional
`kernel` argument to swap it in. `toKernelDiscountInput` builds the kernel
request and `fromKernelDiscountOutput` validates its result. Two extensions are
TypeScript only: decimal percentages and distinct-variant percentage bundles.

- For `commerce_wasm`, pass `commerceInput(manifest, cart)` to
  `runCommerceFunction`. It returns `totalDiscountCents`, one allocation per
  line with its messages, and `autoAddGifts`.
- For `shopify_function`, `runShopifyFunction(manifest, cart)` returns a
  Discount Function `cart.lines.discounts.generate.run` result (API 2026-10).
  It holds one `productDiscountsAdd` operation with `selectionStrategy: "ALL"`
  and one fixed-amount candidate per line, so Shopify applies every allocated
  minor unit. The storefront must add a gift before a discount can target it.
- `formatCommerceFunctionOutput` and `formatShopifyFunctionOutput` also accept
  kernel output directly.

Amounts are integer minor units of the cart currency. `formatMinorUnits` uses
the ISO-4217 digits for that currency (`JPY` 0, `USD` 2, `KWD` 3) and rejects
unknown codes. Both adapters require a cart subtotal equal to the sum of line
totals. Neither adapter deploys or invokes a remote function.
