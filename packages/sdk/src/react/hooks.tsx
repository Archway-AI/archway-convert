"use client";
import type { EvaluationContext } from "@archwayai/convert-rules-engine/types";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  type ReactNode,
} from "react";
import {
  buildAddonToggleMutation,
  resolveOfferAction,
  resolveFlowBinding,
  buildConfiguratorStartedEvent,
  type ConfiguratorLaunchIntent,
  type OfferActionOptions,
  type BoundOffer,
  buildSubscriptionSwitchMutation,
  computeProgressBarState,
  computeProgressBarStateFromCart,
  planFreeGiftMutations,
  resolveAddonAvailability,
  resolveCrossSellOffers,
  resolveSubscriptionOption,
  createTelemetryEmitter,
  type AddonConfig,
  type Cart,
  type CartLine,
  type CartLineInput,
  type CartLineUpdateInput,
  type CrossSellInput,
  type CrossSellOffer,
  type ProgressBarConfig,
  type SellingPlan,
  type TelemetryEmitter,
  type TelemetryEvent,
} from "../core/index.js";

export interface ConvertContextValue {
  cart: Cart;
  onCartLinesAdd: (lines: CartLineInput[]) => unknown;
  onCartLinesRemove: (ids: string[]) => unknown;
  onCartLinesUpdate: (lines: CartLineUpdateInput[]) => unknown;
  onLaunchConfigurator?: ((intent: ConfiguratorLaunchIntent) => unknown) | undefined;
  telemetry?: TelemetryEmitter | undefined;
}
const Context = createContext<ConvertContextValue | null>(null);
export function ConvertProvider({
  children,
  cart,
  onCartLinesAdd,
  onCartLinesRemove,
  onCartLinesUpdate,
  telemetry,
  onLaunchConfigurator,
}: ConvertContextValue & { children: ReactNode }) {
  const value = useMemo(
    () => ({
      cart,
      onCartLinesAdd,
      onCartLinesRemove,
      onCartLinesUpdate,
      onLaunchConfigurator,
      telemetry,
    }),
    [cart, onCartLinesAdd, onCartLinesRemove, onCartLinesUpdate, onLaunchConfigurator, telemetry],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export function useConvertContext() {
  const context = useContext(Context);
  if (!context) throw new Error("Wrap cart controls in ConvertProvider");
  return context;
}

type MutationState<T> = { pending: T; error: null } | { pending: undefined; error: Error };
function useMutation<T>(key: string) {
  const context = useConvertContext();
  const latest = useRef(context);
  useLayoutEffect(() => {
    latest.current = context;
  }, [context]);
  const busy = useRef(new Set<string>());
  const [states, setStates] = useState(new Map<string, MutationState<T>>());
  function update(state?: MutationState<T>) {
    setStates((previous) => {
      const next = new Map(previous);
      if (state) next.set(key, state);
      else next.delete(key);
      return next;
    });
  }
  function clearError() {
    if (!busy.current.has(key)) update();
  }
  async function run(
    target: T,
    mutate: (callbacks: ConvertContextValue) => unknown,
    event: TelemetryEvent | (() => TelemetryEvent | undefined),
  ) {
    if (busy.current.has(key)) return false;
    busy.current.add(key);
    update({ pending: target, error: null });
    try {
      if ((await mutate(latest.current)) === false) {
        update();
        return false;
      }
      const { telemetry } = latest.current;
      const resolvedEvent = typeof event === "function" ? event() : event;
      if (telemetry && resolvedEvent) createTelemetryEmitter({ onEvent: telemetry })(resolvedEvent);
      update();
      return true;
    } catch (reason) {
      update({
        pending: undefined,
        error: reason instanceof Error ? reason : new Error(String(reason)),
      });
      return false;
    } finally {
      busy.current.delete(key);
    }
  }
  const { pending, error = null } = states.get(key) ?? {};
  return { pending, loading: pending !== undefined, error, clearError, run };
}
export function useProgressBar(config: ProgressBarConfig, cartLines?: readonly CartLine[]) {
  const { cart } = useConvertContext();
  const lines = cartLines ?? cart.lines;
  const totals = computeProgressBarStateFromCart(config, lines, cart.currencyCode);
  // Keep gift thresholds on line pricing across adds and removals.
  const useProviderSubtotal =
    config.mode !== "quantity" &&
    cartLines === undefined &&
    !config.tiers.some((tier) => tier.rewardType === "free_gift") &&
    !config.excludedVariantIds?.length &&
    !config.excludedTags?.length &&
    config.giftMarkerAttributeKey === undefined &&
    totals.excludedSubtotalCents === 0 &&
    totals.eligibleSubtotalCents !== cart.subtotalCents;
  const state = useProviderSubtotal
    ? {
        ...totals,
        ...computeProgressBarState(config, cart.subtotalCents, cart.currencyCode),
        eligibleSubtotalCents: Math.max(0, cart.subtotalCents),
        excludedSubtotalCents: 0,
      }
    : totals;
  return { ...state, freeGiftMutations: planFreeGiftMutations(state, lines, config) };
}

type HookOffers = CrossSellInput<{ context?: Omit<EvaluationContext, "cart"> | undefined }>;
function cartOffers(input: HookOffers, cart: Cart) {
  if (input.candidates) return resolveCrossSellOffers({ ...input, cart });
  try {
    return resolveCrossSellOffers({ ...input, context: { ...input.context, cart } });
  } catch {
    return [];
  }
}
export function useFlowBinding(...args: Parameters<typeof resolveFlowBinding>) {
  return resolveFlowBinding(...args);
}

function launchConfigurator(context: ConvertContextValue, intent: ConfiguratorLaunchIntent) {
  if (!context.onLaunchConfigurator) throw new Error("Missing onLaunchConfigurator");
  return context.onLaunchConfigurator(intent);
}

function useOfferMutation(key: string) {
  const { run, pending, ...status } = useMutation<string>(key);
  function execute(
    offer: BoundOffer & { sourceRuleId?: string },
    options: OfferActionOptions,
    sellingPlanId?: string,
  ) {
    let emittedEvent: TelemetryEvent | undefined;
    return run(
      offer.variantId,
      (context) => {
        const action = resolveOfferAction(offer, context.cart, options);
        if (action.kind === "hidden") return false;
        if (action.kind === "launch_configurator") {
          emittedEvent = buildConfiguratorStartedEvent(action.intent);
          return launchConfigurator(context, action.intent);
        }
        if (sellingPlanId !== undefined && !sellingPlanId.trim())
          throw new RangeError("Invalid sellingPlanId");
        emittedEvent = {
          event: "cart_cross_sell_added",
          variantId: offer.variantId,
          quantity: action.quantity,
          sourceRuleId: offer.sourceRuleId,
          sellingPlanId,
        };
        return context.onCartLinesAdd([
          {
            merchandiseId: action.variantId,
            quantity: action.quantity,
            attributes: action.attributes,
            ...(sellingPlanId && { sellingPlanId }),
          },
        ]);
      },
      () => emittedEvent,
    );
  }
  return { ...status, execute, pendingVariantId: pending };
}

export function useCrossSellOfferAction(offer: BoundOffer, options: OfferActionOptions = {}) {
  const { cart } = useConvertContext();
  const { execute, ...status } = useOfferMutation(offer.variantId);
  return {
    ...status,
    action: resolveOfferAction(offer, cart, options),
    execute: (sellingPlanId?: string) => execute(offer, options, sellingPlanId),
  };
}
export function useCrossSell(input: HookOffers) {
  const { cart } = useConvertContext();
  const { execute, ...status } = useOfferMutation("offers");
  const offers = cartOffers(input, cart);
  function add(offer: CrossSellOffer, quantity = 1, sellingPlanId?: string) {
    const current = offers.find((candidate) => candidate.variantId === offer.variantId);
    if (!current) return Promise.resolve(false);
    if (
      current.attributeBinding &&
      offer.attributeBinding &&
      current.attributeBinding !== offer.attributeBinding
    )
      return Promise.resolve(false);
    return execute(
      current.attributeBinding ? current : { ...current, attributeBinding: offer.attributeBinding },
      { ...input.actionOptions, excludeInCart: input.excludeInCart, quantity },
      sellingPlanId,
    );
  }
  return { ...status, offers, add };
}
export function useCartAddon(
  config: AddonConfig,
  cartLines?: readonly CartLine[],
  allAddonVariantIds?: readonly string[],
) {
  const { cart } = useConvertContext();
  const lines = cartLines ?? cart.lines;
  const state = resolveAddonAvailability(config, lines, allAddonVariantIds);
  const { run, pending, ...status } = useMutation<boolean>(config.variantId);
  function toggle() {
    let emittedEvent: TelemetryEvent | undefined;
    return run(
      !state.enabled,
      (context) => {
        const currentLines = cartLines ?? context.cart.lines;
        const currentState = resolveAddonAvailability(config, currentLines, allAddonVariantIds);
        if (!currentState.enabled && !currentState.eligible) return false;
        const mutation = buildAddonToggleMutation(config, currentLines, allAddonVariantIds);
        if (mutation.action === "hidden") return false;
        if (mutation.action === "launch_configurator") {
          emittedEvent = buildConfiguratorStartedEvent(mutation.intent);
          return launchConfigurator(context, mutation.intent);
        }
        const target = mutation.action === "add";
        emittedEvent = {
          event: "cart_addon_toggled",
          variantId: config.variantId,
          enabled: target,
          ...(mutation.action === "remove" ? { lineIds: mutation.lineIds } : {}),
        };
        return mutation.action === "add"
          ? context.onCartLinesAdd([mutation.line])
          : context.onCartLinesRemove(mutation.lineIds);
      },
      () => emittedEvent,
    );
  }
  return { ...status, ...state, enabled: pending ?? state.enabled, toggle };
}
export { useCartAddon as useAddon };

export function useSubscriptionUpgrade(line: CartLine, sellingPlans: readonly SellingPlan[]) {
  const state = resolveSubscriptionOption(line, sellingPlans);
  const { run, pending, ...status } = useMutation<string | null>(line.lineId);
  const activeSellingPlanId = pending === undefined ? state.activeSellingPlanId : pending;
  function switchTo(sellingPlanId: string | null) {
    if (sellingPlanId === activeSellingPlanId) return Promise.resolve(false);
    return run(
      sellingPlanId,
      ({ onCartLinesUpdate }) => {
        if (
          sellingPlanId !== null &&
          !state.options.some((plan) => plan.sellingPlanId === sellingPlanId)
        )
          throw new RangeError("Selling plan is unavailable for this line");
        return onCartLinesUpdate([buildSubscriptionSwitchMutation(line, sellingPlanId)]);
      },
      { event: "subscription_switch_toggled", lineId: line.lineId, sellingPlanId },
    );
  }
  return {
    ...state,
    ...status,
    activeSellingPlanId,
    isSubscribed: activeSellingPlanId !== null,
    switchTo,
  };
}
