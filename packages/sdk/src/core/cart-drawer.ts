import type { CartLine, LineAttribute } from "./cart.js";

export type CountdownTimerConfig = (
  | { mode: "fixed"; deadlineMs: number }
  | { mode: "reservation"; startedAtMs: number; durationMs: number }
) & {
  expiredPolicy?: "hide" | "reset_label" | undefined;
  resetLabel?: string | undefined;
};

export function evaluateCountdownTimer(config: CountdownTimerConfig, nowMs: number) {
  if (
    config.mode === "reservation" &&
    (!Number.isSafeInteger(config.startedAtMs) ||
      !Number.isSafeInteger(config.durationMs) ||
      config.durationMs < 0)
  )
    throw new RangeError("Invalid reservation");
  const deadlineMs =
    config.mode === "fixed" ? config.deadlineMs : config.startedAtMs + config.durationMs;
  const remainingMs = Math.max(0, deadlineMs - nowMs);
  if (![deadlineMs, nowMs, remainingMs].every(Number.isSafeInteger))
    throw new RangeError("Expected safe integer milliseconds");
  const seconds = Math.ceil(remainingMs / 1000);
  const formatted = [Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  const expired = remainingMs === 0;
  const hidden = expired && config.expiredPolicy !== "reset_label";
  return {
    remainingMs,
    formatted,
    expired,
    hidden,
    label: expired ? (config.resetLabel ?? "Expired") : formatted,
  };
}

export interface CartLineDisplay {
  hideQuantity: boolean;
  lockQuantity: boolean;
  disableClick: boolean;
  hidden: boolean;
}

export interface CartLineDisplayRule extends Partial<CartLineDisplay> {
  variantIds?: readonly string[] | undefined;
  tags?: readonly string[] | undefined;
  attributes?: readonly LineAttribute[] | undefined;
}

/** All configured filters on a rule must match. Later rules can override individual flags. */
export function resolveCartLineDisplay(
  line: CartLine,
  rules: readonly CartLineDisplayRule[],
): CartLineDisplay {
  const flags = { hideQuantity: false, lockQuantity: false, disableClick: false, hidden: false };
  for (const rule of rules) {
    if (rule.variantIds && !rule.variantIds.includes(line.variantId)) continue;
    if (rule.tags && !line.tags?.some((tag) => rule.tags?.includes(tag))) continue;
    if (
      rule.attributes &&
      !rule.attributes.every(({ key, value }) =>
        line.attributes?.some((attribute) => attribute.key === key && attribute.value === value),
      )
    )
      continue;
    flags.hideQuantity = rule.hideQuantity ?? flags.hideQuantity;
    flags.lockQuantity = rule.lockQuantity ?? flags.lockQuantity;
    flags.disableClick = rule.disableClick ?? flags.disableClick;
    flags.hidden = rule.hidden ?? flags.hidden;
  }
  return flags;
}

export function previewDiscountCode(value: string, unlockedCodes: readonly string[]) {
  const code = value.trim();
  const unlocked =
    code.length > 0 &&
    unlockedCodes.some((entry) => entry.trim().toUpperCase() === code.toUpperCase());
  return { code, unlocked };
}

export interface WelcomeBackConfig {
  isReturningVisitor: boolean;
  savedCartItems: number;
}
export function shouldShowWelcomeBack({ isReturningVisitor, savedCartItems }: WelcomeBackConfig) {
  return isReturningVisitor && Number.isInteger(savedCartItems) && savedCartItems > 0;
}

export interface TrustSignal {
  iconKey: string;
  label: string;
  sublabel?: string | undefined;
}
