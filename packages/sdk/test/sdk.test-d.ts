import { expectTypeOf, test } from "vitest";
import type {
  AddonConfig,
  AddonState,
  AddonToggleMutation,
  CartLineUpdateInput,
  ConvertApiClient,
  CrossSellInput,
  ProgressBarState,
  SubscriptionOption,
  SubscriptionResolution,
  TelemetryEvent,
  TelemetryOptions,
} from "../src/index.js";
import {
  buildAddonToggleMutation,
  buildSubscriptionSwitchMutation,
  computeProgressBarState,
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
