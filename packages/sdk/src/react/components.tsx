"use client";
import type { ComponentPropsWithoutRef, ReactNode } from "react";
import type { AddonConfig, CartLine, ProgressBarConfig, SellingPlan } from "../core/index.js";
import { useCartAddon, useProgressBar, useSubscriptionUpgrade } from "./hooks.js";

interface Content<T> {
  label?: string | undefined;
  children?: ReactNode | ((state: T) => ReactNode) | undefined;
  render?: ((state: T) => ReactNode) | undefined;
}
function content<T>({ label, render, children }: Content<T>, state: T) {
  if (render) return render(state);
  return typeof children === "function" ? children(state) : (children ?? label);
}
export function ProgressBar({
  config,
  label,
  render,
  children,
  ...props
}: Omit<ComponentPropsWithoutRef<"div">, "children"> &
  Content<ReturnType<typeof useProgressBar>> & { config: ProgressBarConfig }) {
  const state = useProgressBar(config);
  return (
    <div
      {...props}
      role="progressbar"
      aria-label={props["aria-label"] ?? label}
      aria-valuenow={state.tiers.length ? Math.round(state.overallProgressPercent) : undefined}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      {content({ label, render, children }, state)}
    </div>
  );
}
type ButtonProps = Omit<
  ComponentPropsWithoutRef<"button">,
  "children" | "type" | "role" | "onClick"
>;
function Switch({
  label,
  checked,
  busy,
  disabled = false,
  toggle,
  children,
  ...props
}: ButtonProps & {
  label?: string | undefined;
  checked: boolean;
  busy: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      {...props}
      data-state={checked ? "checked" : "unchecked"}
      data-busy={busy}
      type="button"
      role="switch"
      aria-label={props["aria-label"] ?? label}
      aria-checked={checked}
      aria-busy={busy}
      disabled={busy || disabled}
      onClick={toggle}
    >
      {children}
    </button>
  );
}
export function AddonToggle({
  config,
  allAddonVariantIds,
  label,
  render,
  children,
  ...props
}: ButtonProps &
  Content<ReturnType<typeof useCartAddon>> & {
    config: AddonConfig;
    allAddonVariantIds?: readonly string[] | undefined;
  }) {
  const state = useCartAddon(config, undefined, allAddonVariantIds);
  if (!state.eligible && !state.enabled && !state.loading) return null;
  return (
    <Switch
      {...props}
      label={label}
      checked={state.enabled}
      busy={state.loading}
      toggle={state.toggle}
    >
      {content({ label, render, children }, state)}
    </Switch>
  );
}
export function SubscriptionToggle({
  line,
  sellingPlans,
  label,
  render,
  children,
  ...props
}: ButtonProps &
  Content<ReturnType<typeof useSubscriptionUpgrade>> & {
    line: CartLine;
    sellingPlans: readonly SellingPlan[];
  }) {
  const state = useSubscriptionUpgrade(line, sellingPlans);
  const target = state.isSubscribed ? null : state.options[0]?.sellingPlanId;
  return (
    <Switch
      {...props}
      label={label}
      checked={state.isSubscribed}
      busy={state.loading}
      disabled={props.disabled || target === undefined}
      toggle={() => {
        if (target !== undefined) void state.switchTo(target);
      }}
    >
      {content({ label, render, children }, state)}
    </Switch>
  );
}
