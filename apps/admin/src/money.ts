import { currencyDigitsOrUndefined } from "@archwayai/convert-config/currency";

/** Exact decimal string for integer minor units (no float division); fractional values (AOV lifts) divide as a Number. */
function toDecimal(minor: number, digits: number): `${number}` {
  if (!Number.isInteger(minor)) return String(minor / 10 ** digits) as `${number}`;
  const abs = BigInt(Math.abs(minor));
  const scale = 10n ** BigInt(digits);
  const whole = abs / scale;
  const frac = digits === 0 ? "" : `.${String(abs % scale).padStart(digits, "0")}`;
  return `${minor < 0 ? "-" : ""}${whole}${frac}` as `${number}`;
}

/** Formats integer minor units at the currency's ISO-4217 exponent (not ICU display digits). */
export function formatMinorUnitsMoney(minor: number, currency: string, signed = false): string {
  const digits = currencyDigitsOrUndefined(currency) ?? 2;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    signDisplay: signed ? "exceptZero" : "auto",
  }).format(toDecimal(minor, digits));
}

const count = new Intl.NumberFormat("en-US");

/** An amount whose currency is unknown, such as "5,000 minor units". */
export const formatMinorUnits = (minor: number): string =>
  `${count.format(minor)} minor ${minor === 1 ? "unit" : "units"}`;

/** Money when the currency is known, otherwise minor units. A currency is never guessed. */
export const formatAmount = (minor: number, currency: string | null): string =>
  currency === null ? formatMinorUnits(minor) : formatMinorUnitsMoney(minor, currency);
