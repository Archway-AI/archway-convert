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

## Edge routing

Import the isolated edge entry point in middleware. The package root also loads server modules.

```ts
import { createNextEdgeMiddleware } from "@archwayai/convert-landing-pages/edge-middleware";

const route = createNextEdgeMiddleware({
  tenantId,
  tenantSecret,
  countryHeader: "x-vercel-ip-country",
  routes: [
    {
      pathname: "/shop",
      pageKey: "shop",
      targeting: { utm: { campaign: ["launch"] }, countries: ["CA"] },
      experimentKey: "hero",
      canonicalVariantKey: "base",
      variants: [
        { variantKey: "base", weight: 50, rewritePathname: "/pages/base" },
        { variantKey: "offer", weight: 50, rewritePathname: "/pages/offer" },
      ],
    },
  ],
});

const { rewriteUrl, headers, cookies } = await route(request);
```

Apply an internal rewrite when `rewriteUrl` is present. Merge response headers and append each serialized cookie as a separate `Set-Cookie` header. Keep personalized responses out of shared caches. Routes match GET requests in declaration order. Targeting lists are conjunctive across fields. UTM keys omit the `utm_` prefix. Devices use user-agent heuristics and referrers match exact hostnames. For targeted content without an experiment, specify only `rewritePathname` alongside the page key, pathname and targeting.

The lower-level `createConvertEdgeMiddleware` returns a decision including `responseHeaders`. On an experiment route, `fetchRemoteDecision(request, signal, route, subjectToken)` may select a configured variant by key or return `null` to bucket locally. Errors, unknown variants and timeouts pass through without exposure. Local assignment uses the experiment key as the engine experiment ID. Supply the same cookie token to server-side bucketing. For pinned or remote overrides, serve the selected document directly to avoid a second assignment.

`tenantSecret` and `qaPreviewSecret` must each be at least 16 bytes, and the QA secret must differ from the tenant secret. A route that targets `countries` requires `countryHeader`, your platform's trusted geo header; the middleware never falls back to another platform's header.

For QA, sign the exact pin with `signQaPreview(qaPreviewSecret, tenantId, "hero:offer")` on a trusted server. Append the result as `qaSignature` alongside `?experiment=hero:offer`. The value is `<exp>.<signature>`: the signature covers an expiry one hour out by default (`{ ttlSeconds }`, at most seven days), and an expired or unexpiring link never pins. Keep signed preview links internal. Enable `allowQaPin` only in isolated previews. A valid pin bypasses remote decisions, visitor cookie writes, exposure callbacks and signing.

Carry the live `x-convert-exposure` value to checkout. Verify it with `verifyExposureHandoff(token, { tenantId, tenantSecret, subjectToken })` using the visitor cookie. Reject a null result. Apply your attribution window to `issuedAt` in Unix seconds and deduplicate exposures at ingestion. The signature authenticates the assignment but does not enforce expiration or single use.

## Sections and shoppable blocks

Pass `sectionVariants[sectionKey][variantKey]` bindings to `resolveSectionVariants` with a context and section-keyed assignments. Holdouts and unassigned sections keep the original document. Render interpolated strings as text nodes. Only campaign, term and country tokens support substitution, for example `{{ utm.term | All products }}`.

Attach `attributeBinding` to offers and `flowBindings` to the landing page **after** parsing the shared profile. Use `ShoppableLandingPage` for the enriched page. Existing offers keep their behavior. Static values take precedence over named attributes inherited from one qualifying cart line. Missing required values hide the offer by default. Choose `missingPolicy` of `error` or `configure` to change that behavior.

For an offer with `action.type` of `configure`, launch the indicated flow with its preset and attribution. The assigned variant's flow wins over a slot default, followed by the inline binding. Only approved checkout UTM codes travel with the flow. Add the resulting configured selection to the cart after the flow completes.

The quantity break, bundle builder, offer strip and trust signal builders produce MDX markers with structured props. Keep a map of props by unique block key when serializing the markers. Render props through trusted components. Supply public copy and assets only. Validation catches common private data patterns but cannot determine whether arbitrary text identifies someone.
