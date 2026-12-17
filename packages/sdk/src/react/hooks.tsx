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
  buildCrossSellLine,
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
}: ConvertContextValue & { children: ReactNode }) {
  const value = useMemo(
    () => ({ cart, onCartLinesAdd, onCartLinesRemove, onCartLinesUpdate, telemetry }),
    [cart, onCartLinesAdd, onCartLinesRemove, onCartLinesUpdate, telemetry],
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
    event: TelemetryEvent,
  ) {
    if (busy.current.has(key)) return false;
    busy.current.add(key);
    update({ pending: target, error: null });
    try {
      await mutate(latest.current);
      const { telemetry } = latest.current;
      if (telemetry) createTelemetryEmitter({ onEvent: telemetry })(event);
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
    cartLines === undefined &&
    !config.tiers.some((tier) => tier.rewardType === "free_gift") &&
    !config.excludedVariantIds?.length &&
    !config.excludedTags?.length &&
    config.giftMarkerAttributeKey === undefined &&
    totals.excludedSubtotalCents === 0 &&
    totals.eligibleSubtotalCents !== cart.subtotalCents;
  const state = useProviderSubtotal
    ? {
        ...computeProgressBarState(config, cart.subtotalCents, cart.currencyCode),
        eligibleSubtotalCents: Math.max(0, cart.subtotalCents),
        excludedSubtotalCents: 0,
      }
    : totals;
  return { ...state, freeGiftMutations: planFreeGiftMutations(state, lines, config) };
}

type HookOffers = CrossSellInput<{ context?: Omit<EvaluationContext, "cart"> | undefined }>;
function cartOffers(input: HookOffers, cart: Cart) {
  if (input.candidates)
    return resolveCrossSellOffers({
      ...input,
      excludeVariantIds:
        input.excludeInCart === false
          ? input.excludeVariantIds
          : [...(input.excludeVariantIds ?? []), ...cart.lines.map((line) => line.variantId)],
    });
  try {
    return resolveCrossSellOffers({ ...input, context: { ...input.context, cart } });
  } catch {
    return [];
  }
}
export function useCrossSell(input: HookOffers) {
  const { cart } = useConvertContext();
  const offers = cartOffers(input, cart);
  const { run, pending, ...status } = useMutation<string>("offers");
  function add(offer: CrossSellOffer, quantity = 1, sellingPlanId?: string) {
    return run(
      offer.variantId,
      ({ onCartLinesAdd }) => onCartLinesAdd([buildCrossSellLine(offer, quantity, sellingPlanId)]),
      {
        event: "cart_cross_sell_added",
        variantId: offer.variantId,
        quantity,
        sourceRuleId: offer.sourceRuleId,
        sellingPlanId,
      },
    );
  }
  return { ...status, offers, add, pendingVariantId: pending };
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
    if (!state.enabled && !state.eligible) return Promise.resolve(false);
    const mutation = buildAddonToggleMutation(config, lines);
    const target = mutation.action === "add";
    return run(
      target,
      ({ onCartLinesAdd, onCartLinesRemove }) =>
        mutation.action === "add"
          ? onCartLinesAdd([mutation.line])
          : onCartLinesRemove(mutation.lineIds),
      {
        event: "cart_addon_toggled",
        variantId: config.variantId,
        enabled: target,
        ...(mutation.action === "remove" ? { lineIds: mutation.lineIds } : {}),
      },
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
