"use client";
import { inline, group, buttonText, muted } from "./store-layout.js";
import { type ReactNode, useId, useRef, useState } from "react";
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
  singleItemLabel = "One item",
  locale = "en-US",
}: {
  config: QuantityBreakConfig;
  input: QuantityBreakInput;
  label?: string;
  singleItemLabel?: string;
  locale?: string;
}) {
  const name = useId();
  const state = useQuantityBreaks(config, input);
  const [invalid, setInvalid] = useState<string>();
  if (state.action.kind === "hidden") return null;
  const money = (amount: number) => formatMoneyCents(amount, state.currencyCode, locale);
  return (
    <fieldset
      disabled={state.pending}
      aria-labelledby={name}
      style={{
        minWidth: 0,
        margin: 0,
        padding: "1rem",
        borderRadius: "0.75rem",
        fontSize: "0.8125rem",
        lineHeight: "1.125rem",
      }}
    >
      <strong
        id={name}
        style={{
          display: "block",
          margin: 0,
          paddingBottom: "0.75rem",
          borderBottom: "1px solid color-mix(in srgb,currentColor 12%,transparent)",
          fontSize: "0.875rem",
          lineHeight: "1.25rem",
          fontWeight: 500,
        }}
      >
        {label}
      </strong>
      <ul style={{ listStyle: "none", padding: 0 }}>
        {state.tiers.map((tier) => (
          <li key={tier.minQuantity}>
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.5em",
                cursor: "pointer",
                padding: "0.4em 0.75em",
              }}
            >
              <input
                type="radio"
                style={{ position: "absolute", clipPath: "inset(50%)", height: 1, width: 1 }}
                onFocus={(event) =>
                  (event.currentTarget.parentElement!.style.outline = "2px solid currentColor")
                }
                onBlur={(event) => (event.currentTarget.parentElement!.style.outline = "")}
                name={name}
                value={tier.minQuantity}
                checked={invalid === undefined && tier.minQuantity === state.quantity}
                onChange={() => {
                  setInvalid(undefined);
                  state.setQuantity(tier.minQuantity);
                }}
              />
              <span style={muted}>
                {tier.minQuantity === 1 ? singleItemLabel : tier.minQuantity + " or more"}{" "}
                {tier.badge}
              </span>
              <span style={{ marginInlineStart: "auto" }}>
                {tier.reward.type === "percent_off" && tier.reward.percent > 0
                  ? tier.reward.percent + "% off"
                  : money(tier.unitPriceCents)}
              </span>
            </label>
          </li>
        ))}
      </ul>
      <label style={{ display: "grid", gap: "0.4em", fontWeight: 500 }}>
        Quantity
        <input
          type="number"
          min={1}
          step={1}
          style={{
            color: "inherit",
            backgroundColor: "transparent",
            fontSize: "0.875rem",
            fontWeight: 400,
            minHeight: "2.25rem",
            margin: 0,
          }}
          value={invalid ?? state.quantity}
          aria-invalid={invalid !== undefined}
          onChange={({ currentTarget: field }) => {
            const value = field.valueAsNumber;
            if (
              !Number.isSafeInteger(value) ||
              value < 1 ||
              !Number.isSafeInteger(value * input.unitPriceCents + state.addonTotalCents)
            ) {
              setInvalid(field.value);
              return;
            }
            setInvalid(undefined);
            state.setQuantity(value);
          }}
        />
      </label>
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
      {invalid !== undefined ? (
        <p role="alert">Enter a valid whole quantity of at least one.</p>
      ) : (
        <output
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto",
            gap: "0.5em",
            marginBlock: "1em",
            paddingInline: "0.75em",
          }}
        >
          <span style={muted}>Savings</span>
          <span>{money(state.savingsCents)}</span>
          <span style={muted}>Total</span>
          <span>{money(state.totalCents)}</span>
        </output>
      )}
      <button
        type="button"
        style={{
          width: "100%",
          fontSize: "inherit",
          fontWeight: 500,
          minHeight: "2rem",
          margin: 0,
        }}
        disabled={!state.canSubmit || invalid !== undefined}
        onClick={state.add}
      >
        {state.action.kind === "launch_configurator" ? "Configure" : "Add to cart"}
      </button>
      {state.error && <p role="alert">Unable to complete the selection. Try again.</p>}
    </fieldset>
  );
}

export type BundleChoice = Omit<BundleItem, "quantity"> & { label: string; image?: ReactNode };

export function BundleBuilder({
  config,
  items,
  label = "Build a box",
  instructions,
  locale = "en-US",
}: {
  config: BundleBuilderConfig;
  items: readonly BundleChoice[];
  instructions?: string;
  label?: string;
  locale?: string;
}) {
  const heading = useId();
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
    <>
      <h2
        id={heading}
        style={{
          fontSize: 14,
          borderBottom: "1px solid color-mix(in srgb, currentColor 14%, transparent)",
          paddingBottom: "0.85em",
        }}
      >
        {label}
      </h2>
      <fieldset aria-labelledby={heading} style={group} disabled={pending}>
        {instructions && <p style={{ ...muted, fontSize: 13 }}>{instructions}</p>}
        {choices.map(({ key, item, quantity }) => {
          const slot = state.slots.find((s) => s.key === item.slotKey);
          const fixed =
            slot &&
            slot.min > 0 &&
            slot.min === slot.max &&
            items.filter((choice) => choice.slotKey === slot.key).length === 1
              ? slot.min
              : undefined;
          const set = (value: number) => setCounts((previous) => new Map(previous).set(key, value));
          const units = fixed ?? (quantity || 1);
          return (
            <label style={{ ...inline, marginBlock: "0.2em" }} key={key}>
              {item.image}
              <span style={{ flex: 1 }}>
                {item.label}
                {units > 1 && " × " + units}
                <br />
                {money(item.unitPriceCents * units)}
              </span>
              {fixed ? (
                <input
                  type="checkbox"
                  checked={quantity === fixed}
                  onChange={(event) => set(event.currentTarget.checked ? fixed : 0)}
                />
              ) : (
                <input
                  type="number"
                  style={{ maxWidth: "5em" }}
                  min={0}
                  max={maxItemQty}
                  step={1}
                  value={quantity}
                  onChange={(event) => {
                    const value = Number(event.currentTarget.value);
                    if (Number.isSafeInteger(value) && value >= 0 && value <= maxItemQty)
                      set(value);
                  }}
                />
              )}
            </label>
          );
        })}
        <output
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto",
            gap: "0.5em",
            fontSize: 13,
            paddingInlineStart: "1em",
            marginBlock: "0.6em",
          }}
        >
          {!state.readyToAdd && (
            <span style={{ gridColumn: "1/-1" }}>
              {state.count} of {state.requiredCount}
              {state.slots.map((slot) => (
                <span key={slot.key}>
                  {" "}
                  {slot.key} {slot.selected} (min {slot.min}, max {slot.max})
                </span>
              ))}
            </span>
          )}
          Bundle discount<span>{money(-state.savingsCents || 0)}</span>
          Total<span>{money(state.totalCents)}</span>
        </output>
        {error && (
          <p style={{ fontSize: 13 }} role="alert">
            Could not add this bundle. Check your cart before trying again.
          </p>
        )}
        <button style={buttonText} type="button" disabled={!state.readyToAdd} onClick={add}>
          {error ? "Try again" : "Add bundle to cart"}
        </button>
      </fieldset>
    </>
  );
}
