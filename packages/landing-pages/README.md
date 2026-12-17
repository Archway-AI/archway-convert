# Shoppable landing pages

Call `resolveLandingPage` on the server with the tenant's parsed `ConvertProfile`, slug, rules-engine evaluation context, document loader, and Storefront resolver. The function returns `null` before loading content or products if the page is missing, disabled, or ineligible.

## Routing and content

`routeLandingPage` computes the route without I/O. Each populated targeting list must match. A single customer tag is sufficient. Country codes ignore case. Tags and UTM values match exactly.

Supply `identity` with the tenant ID, tenant secret, and stable session or cart token for running and concluded landing-page experiments. The loader receives the CMS document reference, optional MDX bundle reference, and assigned variant and block keys. Use those keys to select the variant document. Holdouts retain content and attribution and receive no offers.

Return the original MDX string from `loadDocument`. Place a standalone marker on its own line with blank lines around it.

```mdx
<OfferSlot slotKey="hero" />
```

Render `content.blocks` with `content.slots` indexed by `blockIndex`. Skip indices in `content.unboundSlotBlockIndices` for holdouts and unavailable offers. Keep other custom JSX. Markers support extra quoted props and empty paired tags. The original string remains in `content.source`. Render personalized `crossSells` separately.

## Checkout

`createStorefrontResolver({ origin, headers })` queries the shop's Storefront 2026-10 endpoint. Each request times out after 5 seconds by default. Set `timeoutMs` to change the deadline or pass an abort signal to `resolver.resolve(bindings, signal)`. The resolver throws if it needs more than `maxSellingPlanPages` pages per variant (default 10, including the first page).

Prices use integer currency minor units. A selling plan uses the first price adjustment of its matching allocation. Unavailable variants and missing plans produce no offer.

Pass selected offers to `cartLinesAdd(cartId, [{ offer, quantity: 1 }])`. Check the returned `warnings` for changes to the requested lines.

For an existing cart, pass its latest attributes to `cartAttributesUpdate(cartId, attribution, cart.attributes)`. The mutation replaces the entire attribute list. The helper preserves unrelated attributes, replaces previous landing-page attribution, and merges `checkout_experiments` with the current assignment taking precedence. Omit the third argument only for a cart without attributes.

Submit each GraphQL request on the server. Check GraphQL errors and mutation user errors before redirecting to checkout.

Only approved UTM codes of 1 to 128 ASCII letters, digits, underscores, or hyphens enter checkout. Set `attributionAllowlist.utmSources` and `attributionAllowlist.utmCampaigns` to public marketing codes. Each omitted list defaults to its page targeting list. Keep customer data out of these lists. The order handler can read the JSON cart attribute `checkout_experiments` as an experiment-key to variant-key map.
