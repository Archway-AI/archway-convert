import {
  currencyDigits,
  formatMinorUnits,
  isKnownCurrencyCode,
  parseDecimalMoneyToMinorUnits,
} from "@archwayai/convert-config/currency";
import { list, objects, type Json } from "./promo-builder";

/** An ISO-4217 code, or null when nothing says which currency amounts are in. */
export type RulesetCurrency = string | null;

/**
 * The currency that a rule's own conditions limit it to. A rule that matches on any condition can
 * also match carts in other currencies, so its currency condition says nothing about its amounts.
 */
export function pinnedCurrency(rule: {
  readonly match?: unknown;
  readonly conditions?: unknown;
}): RulesetCurrency {
  if (rule.match === "any") return null;
  for (const { type, operator, currencies } of objects(rule.conditions)) {
    const [code, ...others] = list(currencies);
    if (type === "currency_code" && operator === "in" && !others.length)
      if (typeof code === "string" && isKnownCurrencyCode(code)) return code;
  }
  return null;
}

/**
 * The currency of a rule's amounts, or of the whole store when no rule is given. Only currencies
 * the profile spells out count, so a live store that names none or several resolves to null. A code
 * without known minor units still counts as one of several.
 */
export function resolveRulesetCurrency(
  profile: Json | undefined,
  rule?: Json,
  isSample = false,
): RulesetCurrency {
  const pinned = rule && pinnedCurrency(rule);
  if (pinned) return pinned;
  const codes = new Set(
    [...objects(profile?.["blocks"]), ...objects(profile?.["promoPlacements"])].flatMap(
      ({ currencyCode }) =>
        typeof currencyCode === "string" && /^[A-Z]{3}$/.test(currencyCode) ? currencyCode : [],
    ),
  );
  const [only = null] = codes;
  if (codes.size === 0) return isSample ? "USD" : null;
  return codes.size === 1 && only !== null && isKnownCurrencyCode(only) ? only : null;
}

/** The exact minor units of a typed amount. Without a currency, the text is minor units already. */
export function parseAmount(raw: string, currency: RulesetCurrency): number | undefined {
  const value = raw.trim();
  if (currency !== null) return parseDecimalMoneyToMinorUnits(value, currency);
  const units = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(units) ? units : undefined;
}

/** The text that `parseAmount` reads back as the same minor units. Blank for anything else. */
export function amountText(minor: unknown, currency: RulesetCurrency): string {
  if (typeof minor !== "number" || !Number.isSafeInteger(minor) || minor < 0) return "";
  return currency === null ? String(minor) : formatMinorUnits(minor, currency);
}

/** The same minor units written in another currency. Text that is not an amount stays as typed. */
export function rebaseAmount(raw: string, from: RulesetCurrency, to: RulesetCurrency): string {
  const minor = from === to ? undefined : parseAmount(raw, from);
  return minor === undefined ? raw : amountText(minor, to);
}

/** How to type an amount, such as "an amount of 0 or more with up to 2 decimals". */
export function amountHint(currency: RulesetCurrency): string {
  if (currency === null) return "a whole number of minor units, 0 or more";
  const digits = currencyDigits(currency);
  return digits
    ? `an amount of 0 or more with up to ${digits} decimals`
    : "a whole amount of 0 or more";
}
