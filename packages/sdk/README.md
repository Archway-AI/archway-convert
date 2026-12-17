# @archway/convert-sdk

Import the framework-independent API from `@archway/convert-sdk/core`.
The package root exports both core and React controls. The root and
`@archway/convert-sdk/react` require React 19.
The SDK uses integer minor units and the rules engine's cart shape. Map Storefront
line IDs to `lineId`, merchandise IDs to `variantId`, and line attributes to
`{ key, value }` pairs.

```tsx
import {
  AddonToggle,
  ConvertProvider,
  ProgressBar,
  type ConvertContextValue,
} from "@archway/convert-sdk/react";

export function CartControls(props: ConvertContextValue) {
  return (
    <ConvertProvider {...props}>
      <ProgressBar
        label="Free shipping"
        config={{ tiers: [{ thresholdCents: 5000, rewardType: "free_shipping" }] }}
      >
        {({ isComplete, overallProgressPercent }) =>
          isComplete ? "Free shipping unlocked" : Math.floor(overallProgressPercent) + "%"
        }
      </ProgressBar>
      <AddonToggle
        label="Gift wrap"
        config={{
          variantId: "wrap-variant",
          customAttributes: [{ key: "_gift_wrap", value: "true" }],
        }}
      />
    </ConvertProvider>
  );
}
```

The storefront owns the cart. Callbacks receive arrays of line inputs, IDs to
remove, or updates. Return the mutation promise, reject on GraphQL errors and
refresh the provider cart on success. Hooks expose pending changes until the
promise settles, ignore duplicate clicks while pending, and return false on
failure. Read `error` for details and call `clearError()` to dismiss it. Add-on
mutations are tracked by variant ID and subscription changes by line ID.

Set `config.currencyCode` on the progress bar to guard against a cart in a
different currency. A mismatch sets `currencyMismatch` and disables rewards.
Use `aria-valuetext` to describe the remaining amount in the cart's currency.

Use `useProgressBar(config, cartLines)` to calculate progress from unit prices
and quantities. The hook uses provider lines by default. Gift tiers, exclusions
and explicit lines use line pricing, so pass prices that reflect the discounts
you want to count. Existing bars without those options retain the provider
subtotal unless a priced gift is excluded. Set `excludedVariantIds` or
`excludedTags` for exact, case-sensitive exclusions. Only the marker
`_archway_convert_gift=true` identifies a managed gift. Override its key with
`giftMarkerAttributeKey`. An unmarked purchase of the same variant still counts.

Apply `freeGiftMutations` through your cart API and refresh the cart before
replanning. Preserve the marker on additions and use the cart API's quantity
update for `update_quantity`. Hooks never submit these plans during render.

`useAddon(config, cartLines, allAddonVariantIds)` is also available as
`useCartAddon`. Pass all add-on variant IDs to the hook or to `AddonToggle`
so add-ons cannot qualify each other. One regular line must match a value in
each supplied list of `requiredProductIds`, `requiredVariantIds` and
`requiredTags`. The hook returns `eligible` and `orphanRemoval`. For a single
removal across multiple add-ons, apply `planOrphanAddonRemovals(addons, lines)`.
Set `autoRemoveOrphan: false` to keep an add-on after its anchor leaves.

For subscriptions, supply eligible plans from your subscriptions integration.
When a line already has a discounted price, supply its undiscounted
`oneTimePriceCents` for comparison. The toggle picks the first eligible plan
or clears the active plan. Use `useSubscriptionUpgrade().switchTo` with a
specific ID for a plan selector.

Use `useCrossSell({ ruleset })` to evaluate the provider cart locally. For
remote ranking, `createConvertApiClient({ baseUrl, tenantId }).fetchOffers({ rulesetId, context })`
expects `POST /v1/offers` under the base URL with an `x-tenant-id` header and a JSON
body. The assumed response contains ranked candidates under `candidates` or
`offers`. Pass the returned array to `resolveCrossSellOffers({ candidates })`
or `useCrossSell({ candidates })`. The hook excludes cart variants by default.
Set `excludeInCart: false` to allow repeats from the cart. Both paths keep the
first offer per variant before applying `maxItems`.

Pass `headers` to the client or individual request and an optional `signal` to
the request. Cancellation and network failures return an empty list. The timeout
defaults to two seconds and is capped at ten seconds.

Pass `createTelemetryEmitter({ onEvent })` as the provider's `telemetry` prop
to record successful changes. Call the emitter directly for checkout block
views and interactions. Browser delivery requires opting into
`pushToDataLayer` or `dispatchCustomEvent`.

## Configured offers

Supply an `attributeBinding` on an offer or add-on, or pass a variant-indexed
`attributeBindings` map to `useCrossSell`. Use `resolveOfferAction` in a headless cart.

```ts
import { resolveOfferAction, type Cart } from "@archway/convert-sdk/core";

export function companion(cart: Cart, triggerLineId: string) {
  return resolveOfferAction(
    {
      variantId: "companion",
      attributeBinding: {
        mode: "inherit_from_cart",
        sourceStrategy: "trigger_line",
        requiredKeys: ["design_id"],
        optionalKeys: ["finish"],
        missingPolicy: "launch_configurator",
        configuratorFlowKey: "choose-design",
      },
    },
    cart,
    { triggerLineId },
  );
}
```

The default strategy takes the first active matching line with all required
values. Primary selection uses `primaryLineId` or the first active line. Trigger
selection requires `triggerLineId`. Only listed keys are copied. Remapped
inherited values take precedence over static attributes. Missing context hides
the offer unless a configured fallback is available. An add-on with unresolved
inheritance cannot safely identify lines for automatic removal.

Handle `direct_add`, `hidden` and `launch_configurator` separately. In React,
supply `onLaunchConfigurator` to the provider and use
`useCrossSellOfferAction(offer, options)` for the resolved action and its
`execute()` callback. Resolve experiment routes with
`resolveFlowBinding(binding, assignment)`. Holdouts and unknown assignments
return null. Pass the chosen flow and preset to a `requires_configuration`
binding and the experiment ID and variant key in `options.experiment`.
The provider reports successful launches. Emit
`buildConfiguratorCompletedEvent(intent)` after completion. Use opaque IDs
and keys. Keep personal data out of identifiers and telemetry.

## Packs, boxes and cart controls

`QuantityBreakSelector` takes `config` and `input` like `evaluateQuantityBreaks`.
The highest eligible tier applies to each unit. Percent rewards use whole
percentages and prices round half up once per unit. The config's selling plan
enables a checkbox. A selected input plan and checked extras go into the same
direct cart submission. Configurator launches preserve quantity and bundle key
and submit no cart lines.

`BundleBuilder` takes a config and labeled items. Boxes can be submitted at
exact configured counts when all slot limits hold. The host supplies a
`bundleKey` for grouping. The SDK quotes rewards and add-on prices. The
storefront and checkout must enforce pricing and discounts.

Set progress `mode` to `quantity` with `thresholdQuantity` tiers for item counts.
Pass the returned `unlockedCodes` to `DiscountCodeInput` for preview.
Percentage add-ons use integer basis points. Subtotal tiers select the highest
eligible minimum and fall back to `priceCents` or zero.

Compose a controlled `SmartCartDrawer` with children. Supply an initial
`nowMs` to `CountdownTimer` on both server and client. Reservations also need
a stable `startedAtMs`. Supply the store's calendar date as `todayIso` to gift
validation. Blackout weekdays run from Sunday (0) to Saturday (6).
