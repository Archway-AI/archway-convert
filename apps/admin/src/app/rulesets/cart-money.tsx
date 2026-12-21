"use client";
import { useState, type ReactNode } from "react";
import { formatAmount, formatMinorUnits } from "../../money";
import { Choice } from "../config/form-fields";
import {
  amountHint,
  amountText,
  parseAmount,
  rebaseAmount,
  type RulesetCurrency,
} from "../config/ruleset-currency";
import { mugPriceCents } from "./preview";

const MINOR_UNITS = "minor";
const commonCurrencies = ["USD", "EUR", "GBP", "CAD", "JPY", "KWD"];

/** A whole number in range, or undefined. */
export function inRange(value: string, min: number, max: number) {
  const number = Number(value);
  return /^\d+$/.test(value.trim()) && number >= min && number <= max ? number : undefined;
}

export interface CartAmounts {
  readonly quantity: number;
  readonly unitPriceCents: number;
  readonly subtotalCents: number;
}

/** What the typed price and quantity add up to, or what to fix first. */
export function readAmounts(
  price: string,
  quantityText: string,
  currency: RulesetCurrency,
): CartAmounts | string {
  const quantity = inRange(quantityText, 1, 99);
  if (quantity === undefined) return "Enter a whole quantity from 1 to 99.";
  const unitPriceCents = parseAmount(price, currency);
  if (unitPriceCents === undefined) return `Enter a unit price as ${amountHint(currency)}.`;
  const subtotalCents = quantity * unitPriceCents;
  return Number.isSafeInteger(subtotalCents) && subtotalCents >= 0
    ? { quantity, unitPriceCents, subtotalCents }
    : "Enter a smaller unit price or quantity.";
}

/**
 * The currency and unit price of a simulated cart. `pins` holds, for each rule, the currency it is
 * limited to. The cart can only change currency when the store's is unknown or a rule needs another.
 * Without a store currency, the cart starts in the one that all of `startingPins` agree on. Those
 * are always choices too, so the selector can show the currency the cart is in.
 */
export function useCartMoney(
  store: RulesetCurrency,
  pins: readonly (RulesetCurrency | undefined)[],
  startingPins = pins,
) {
  const [choice, setChoice] = useState<string | null>(null);
  const [first = null] = startingPins;
  const initial = store ?? (startingPins.every((pin) => pin === first) ? first : null);
  const pinned = [...startingPins, ...pins].filter((pin) => typeof pin === "string");
  const open = store === null || pinned.some((pin) => pin !== store);
  const codes = [...new Set([...(store ? [store] : []), ...pinned, ...commonCurrencies])];
  const picked = choice !== null && codes.includes(choice) ? choice : initial;
  const currency = !open ? initial : store === null && choice === MINOR_UNITS ? null : picked;

  // The text keeps the currency it was typed in, so another one shows the same minor units.
  const [typed, setTyped] = useState({ text: amountText(mugPriceCents, currency), currency });
  const selector: ReactNode = open && (
    <Choice<string>
      label="Cart currency"
      value={currency ?? MINOR_UNITS}
      options={[
        ...(store === null ? [[MINOR_UNITS, "Minor units"] as const] : []),
        ...codes.map((code) => [code, code] as const),
      ]}
      onChange={setChoice}
    />
  );
  return {
    currency,
    selector,
    price: rebaseAmount(typed.text, typed.currency, currency),
    priceLabel: `Unit price (${currency ?? "minor units"})`,
    setPrice: (text: string) => setTyped({ text, currency }),
    /** An amount as shoppers see it, with its minor units while the currency is a choice. */
    show: (minor: number) =>
      formatAmount(minor, currency) +
      (open && currency !== null ? ` (${formatMinorUnits(minor)})` : ""),
  };
}
