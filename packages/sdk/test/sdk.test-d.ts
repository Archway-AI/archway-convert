import { expectTypeOf, test } from "vitest";
import type {
  AddonConfig,
  AddonState,
  AddonToggleMutation,
  CartLineUpdateInput,
  ConvertApiClient,
  CrossSellInput,
  FreeGiftMutation,
  ProgressBarConfig,
  ProgressBarExclusions,
  ProgressBarState,
  SubscriptionOption,
  SubscriptionResolution,
  TelemetryEvent,
  TelemetryOptions,
} from "../src/index.js";
import {
  buildAddonToggleMutation,
  buildSubscriptionSwitchMutation,
  computeEligibleSubtotalCents,
  computeProgressBarState,
  computeProgressBarStateFromCart,
  isAddonEligible,
  planFreeGiftMutations,
  planOrphanAddonRemovals,
  createConvertApiClient,
  resolveAddonState,
  resolveSubscriptionOption,
} from "../src/core/index.js";

test("exports named results through both core entry points", () => {
  expectTypeOf(computeProgressBarState).returns.toEqualTypeOf<ProgressBarState>();
  expectTypeOf(resolveAddonState).returns.toEqualTypeOf<AddonState>();
  expectTypeOf(buildAddonToggleMutation).returns.toEqualTypeOf<AddonToggleMutation>();
  expectTypeOf(buildSubscriptionSwitchMutation).returns.toEqualTypeOf<CartLineUpdateInput>();
  expectTypeOf(resolveSubscriptionOption).returns.toEqualTypeOf<SubscriptionResolution>();
  expectTypeOf<SubscriptionResolution["options"][number]>().toEqualTypeOf<SubscriptionOption>();
  expectTypeOf(createConvertApiClient).returns.toEqualTypeOf<ConvertApiClient>();
});

test("accepts explicit undefined and typed checkout attribution", () => {
  expectTypeOf({
    variantId: "v",
    customAttributes: undefined,
    requiredTags: undefined,
    requiredProductIds: undefined,
    requiredVariantIds: undefined,
    autoRemoveOrphan: undefined,
    sellingPlanId: undefined,
  }).toExtend<AddonConfig>();
  expectTypeOf({
    candidates: [],
    maxItems: undefined,
    excludeInCart: undefined,
  }).toExtend<CrossSellInput>();
  expectTypeOf({ onEvent: undefined }).toExtend<TelemetryOptions>();
  const view = {
    event: "checkout_block_viewed",
    blockId: "b",
    blockType: "offer",
    slot: "cart",
    experimentId: "exp",
    variantKey: "a",
    sourceApp: "checkout",
    cartToken: undefined,
    currencyCode: "USD",
    subtotalCents: 100,
  } satisfies TelemetryEvent;
  expectTypeOf({
    ...view,
    event: "checkout_block_interacted",
    action: "add",
    variantId: "v",
  } as const).toExtend<TelemetryEvent>();
  expectTypeOf<
    Extract<TelemetryEvent, { event: "cart_cross_sell_added" }>["sourceRuleId" | "sellingPlanId"]
  >().toEqualTypeOf<string | undefined>();
  expectTypeOf<Extract<TelemetryEvent, { event: "cart_addon_toggled" }>["lineIds"]>().toEqualTypeOf<
    readonly string[] | undefined
  >();
});

test("exposes cart progress, gift actions and scoped add-ons", () => {
  const exclusions = {
    excludedVariantIds: undefined,
    excludedTags: undefined,
    giftMarkerAttributeKey: undefined,
  } satisfies ProgressBarExclusions;
  const config = { ...exclusions, tiers: [] } satisfies ProgressBarConfig;
  expectTypeOf(computeEligibleSubtotalCents([], config)).toEqualTypeOf<number>();
  const state = computeProgressBarStateFromCart(config, [], undefined);
  expectTypeOf(state).toExtend<
    ProgressBarState & {
      eligibleSubtotalCents: number;
      excludedSubtotalCents: number;
    }
  >();
  expectTypeOf(planFreeGiftMutations(state, [], exclusions)).toEqualTypeOf<FreeGiftMutation[]>();
  expectTypeOf<
    Extract<FreeGiftMutation, { action: "update_quantity" }>["quantity"]
  >().toEqualTypeOf<1>();
  expectTypeOf(isAddonEligible).returns.toEqualTypeOf<boolean>();
  expectTypeOf(planOrphanAddonRemovals).returns.toExtend<null | {
    action: "remove";
    lineIds: string[];
  }>();
});
