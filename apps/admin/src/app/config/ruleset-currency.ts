import {
  currencyDigits,
  formatMinorUnits,
  isKnownCurrencyCode,
  parseDecimalMoneyToMinorUnits,
} from "@archwayai/convert-config/currency";
import { list, objects, type Json } from "./promo-builder";

/** An ISO-4217 code, or null when nothing says which currency amounts are in. */
export type RulesetCurrency = string | null;

const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

interface RuleScope {
  readonly match?: unknown;
  readonly conditions?: unknown;
}

const MAX_DEPTH = 64;

/**
 * The currencies a cart can be in when a condition matches. Undefined means any currency. Codes
 * without known minor units count too, so a condition for one still limits the cart. "All" keeps
 * the currencies its limited conditions share. "Any" has a limit only when each condition has one.
 */
function allowedCurrencies(condition: Json, depth = 0): ReadonlySet<string> | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const { type, operator, match } = condition;
  if (type === "currency_code" && operator === "in") {
    return new Set(
      list(condition["currencies"]).filter(
        (code): code is string => typeof code === "string" && CURRENCY_CODE_RE.test(code),
      ),
    );
  }
  if (type !== "group" || (match !== "all" && match !== "any")) return undefined;
  const children = objects(condition["conditions"]).map((child) =>
    allowedCurrencies(child, depth + 1),
  );
  const limits = children.filter((codes) => codes !== undefined);
  if (!limits.length || (match === "any" && limits.length < children.length)) return undefined;
  return limits.reduce((left, right) =>
    match === "any"
      ? new Set([...left, ...right])
      : new Set([...left].filter((code) => right.has(code))),
  );
}

/**
 * The currency that a rule's own conditions limit it to, at any depth. Undefined means they do not
 * limit it. Null means they do, but to several currencies, to none or to one without known minor
 * units, so its amounts stay in minor units.
 */
export function pinnedCurrency(rule: RuleScope): RulesetCurrency | undefined {
  const allowed = allowedCurrencies({
    type: "group",
    match: rule.match === "any" ? "any" : "all",
    conditions: rule.conditions,
  });
  if (allowed === undefined) return undefined;
  const [only] = allowed;
  return allowed.size === 1 && only !== undefined && isKnownCurrencyCode(only) ? only : null;
}

/** What a rule's amounts are in. Only a rule that its conditions do not limit uses the store's. */
export function ruleCurrency(rule: RuleScope, storeCurrency: RulesetCurrency): RulesetCurrency {
  const pin = pinnedCurrency(rule);
  return pin === undefined ? storeCurrency : pin;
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
  if (pinned !== undefined) return pinned;
  const codes = new Set(
    [...objects(profile?.["blocks"]), ...objects(profile?.["promoPlacements"])].flatMap(
      ({ currencyCode }) =>
        typeof currencyCode === "string" && CURRENCY_CODE_RE.test(currencyCode) ? currencyCode : [],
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
