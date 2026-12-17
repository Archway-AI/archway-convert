"use client";
import { useId, useRef, useState } from "react";
import {
  evaluateBundleBuilder,
  evaluateQuantityBreaks,
  type BundleBuilderConfig,
  type BundleItem,
  type QuantityBreakConfig,
  type QuantityBreakInput,
} from "../core/quantity-breaks.js";
import { formatMoneyCents } from "../core/progress-bar.js";
import { buildConfiguratorStartedEvent, createTelemetryEmitter } from "../core/telemetry.js";
import { useConvertContext } from "./hooks.js";

function useSubmission(submit: () => unknown) {
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  async function add() {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      return (await submit()) !== false;
    } catch (reason) {
      setError(reason instanceof Error ? reason : new Error(String(reason)));
      return false;
    } finally {
      setPending(false);
      busy.current = false;
    }
  }
  return { add, pending, error };
}

export function useQuantityBreaks(config: QuantityBreakConfig, input: QuantityBreakInput) {
  const { cart, onCartLinesAdd, onLaunchConfigurator, telemetry } = useConvertContext();
  const [quantity, setQuantity] = useState(input.quantity);
  const [subscribed, setSubscribed] = useState(input.sellingPlanId !== undefined);
  const [checked, setChecked] = useState<readonly string[]>(input.checkedAddonVariantIds ?? []);
  const { sellingPlanId = config.sellingPlanId, ...base } = input;
  const state = evaluateQuantityBreaks(config, {
    ...base,
    cart: input.cart ?? cart,
    ...(quantity !== undefined && { quantity }),
    ...(subscribed && sellingPlanId !== undefined && { sellingPlanId }),
    checkedAddonVariantIds: checked,
  });
  const { action } = state;
  const submission = useSubmission(async () => {
    if (action.kind === "direct_add") return onCartLinesAdd(state.cartLinesToAdd);
    if (action.kind === "hidden" || !onLaunchConfigurator) return false;
    if ((await onLaunchConfigurator(action.intent)) === false) return false;
    if (telemetry)
      createTelemetryEmitter({ onEvent: telemetry })(buildConfiguratorStartedEvent(action.intent));
    return true;
  });
  return {
    ...state,
    ...submission,
    subscribed,
    setSubscribed,
    checked,
    setChecked,
    setQuantity,
    sellingPlanId,
    currencyCode: cart.currencyCode,
    canSubmit:
      action.kind === "direct_add" ||
      (action.kind === "launch_configurator" && !!onLaunchConfigurator),
  };
}

export function QuantityBreakSelector({
  config,
  input,
  label = "Quantity",
  locale = "en-US",
}: {
  config: QuantityBreakConfig;
  input: QuantityBreakInput;
  label?: string;
  locale?: string;
}) {
  const name = useId();
  const state = useQuantityBreaks(config, input);
  if (state.action.kind === "hidden") return null;
  const money = (amount: number) => formatMoneyCents(amount, state.currencyCode, locale);
  return (
    <fieldset disabled={state.pending}>
      <legend>{label}</legend>
      {state.tiers.map((tier) => (
        <label key={tier.minQuantity}>
          <input
            type="radio"
            name={name}
            value={tier.minQuantity}
            checked={tier.minQuantity === state.quantity}
            onChange={() => state.setQuantity(tier.minQuantity)}
          />
          {tier.minQuantity} × {money(tier.unitPriceCents)} {tier.badge}
        </label>
      ))}
      {state.action.kind === "direct_add" && (
        <>
          {state.sellingPlanId?.trim() && (
            <label>
              <input
                type="checkbox"
                checked={state.subscribed}
                onChange={(event) => state.setSubscribed(event.currentTarget.checked)}
              />
              Subscribe
            </label>
          )}
          {config.addons?.map((addon) => (
            <label key={addon.variantId}>
              <input
                type="checkbox"
                checked={state.checked.includes(addon.variantId)}
                onChange={(event) => {
                  const isChecked = event.currentTarget.checked;
                  state.setChecked((prev) =>
                    isChecked
                      ? prev.includes(addon.variantId)
                        ? prev
                        : [...prev, addon.variantId]
                      : prev.filter((id) => id !== addon.variantId),
                  );
                }}
              />
              {addon.label} · {addon.quantity ?? 1} × {money(addon.unitPriceCents)}
            </label>
          ))}
        </>
      )}
      <output>
        {state.quantity} × {money(state.unitPriceCents)} · Total {money(state.totalCents)} · Save{" "}
        {money(state.savingsCents)}
      </output>
      <button type="button" disabled={!state.canSubmit} onClick={state.add}>
        {state.action.kind === "launch_configurator" ? "Configure" : "Add to cart"}
      </button>
      {state.error && <p role="alert">Unable to complete the selection. Please try again.</p>}
    </fieldset>
  );
}

export type BundleChoice = Omit<BundleItem, "quantity"> & { label: string };

export function BundleBuilder({
  config,
  items,
  label = "Build a box",
  locale = "en-US",
}: {
  config: BundleBuilderConfig;
  items: readonly BundleChoice[];
  label?: string;
  locale?: string;
}) {
  const { cart, onCartLinesAdd } = useConvertContext();
  const [counts, setCounts] = useState(new Map<string, number>());
  const choices = items.map((item, index) => {
    const key = `${index}:${JSON.stringify([item.slotKey, item.variantId])}`;
    return { key, item, quantity: counts.get(key) ?? 0 };
  });
  const state = evaluateBundleBuilder(
    config,
    choices.flatMap(({ item, quantity }) => (quantity ? [{ ...item, quantity }] : [])),
  );
  const maxItemQty = Math.max(1000, state.requiredCount);
  const { add, pending, error } = useSubmission(
    () => state.readyToAdd && onCartLinesAdd(state.cartLinesToAdd),
  );
  const money = (amount: number) => formatMoneyCents(amount, cart.currencyCode, locale);
  return (
    <fieldset disabled={pending}>
      <legend>{label}</legend>
      {choices.map(({ key, item, quantity }) => (
        <label key={key}>
          {item.label}
          <input
            type="number"
            min={0}
            max={maxItemQty}
            step={1}
            value={quantity}
            onChange={(event) => {
              const value = Number(event.currentTarget.value);
              if (Number.isSafeInteger(value) && value >= 0 && value <= maxItemQty)
                setCounts((previous) => new Map(previous).set(key, value));
            }}
          />
        </label>
      ))}
      <output>
        {state.count} of {state.requiredCount} · Total {money(state.totalCents)} · Save{" "}
        {money(state.savingsCents)}
        {state.slots.map((slot) => (
          <span key={slot.key}>
            {" "}
            {slot.key} {slot.selected} (min {slot.min}, max {slot.max})
          </span>
        ))}
      </output>
      <button type="button" disabled={!state.readyToAdd} onClick={add}>
        Add box to cart
      </button>
      {error && <p role="alert">Unable to add the box. Please try again.</p>}
    </fieldset>
  );
}
