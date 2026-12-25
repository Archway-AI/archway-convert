/**
 * ISO-4217 Table A.1 minor-unit exponents, identical to `CURRENCIES`/`DIGITS` in
 * `crates/convert-kernel/src/shopify_abi.rs`. Never ask ICU: it reports display digits
 * (for example 0 for IDR, HUF, COP, AFN and ALL), which would diverge from the Rust kernel.
 * Codes are consecutive three-letter chunks; `DIGITS` holds one exponent per code.
 */
const CURRENCIES =
  "AEDAFNALLAMDANGAOAARSAUDAWGAZNBAMBBDBDTBGNBHDBIFBMDBNDBOBBRLBSDBTNBWPBYNBZDCADCDFCHFCLFCLPCNYCOPCRCCUCCUPCVECZKDJFDKKDOPDZDEGPERNETBEURFJDFKPGBPGELGHSGIPGMDGNFGTQGYDHKDHNLHRKHTGHUFIDRILSINRIQDIRRISKJMDJODJPYKESKGSKHRKMFKPWKRWKWDKYDKZTLAKLBPLKRLRDLSLLYDMADMDLMGAMKDMMKMNTMOPMRUMURMVRMWKMXNMYRMZNNADNGNNIONOKNPRNZDOMRPABPENPGKPHPPKRPLNPYGQARRONRSDRUBRWFSARSBDSCRSDGSEKSGDSHPSLESLLSOSSRDSSPSTNSVCSYPSZLTHBTJSTMTTNDTOPTRYTTDTWDTZSUAHUGXUSDUYIUYUUYWUZSVESVNDVUVWSTXAFXCDXCGXDRXOFXPFXSUYERZARZMWZWGZWL";
const DIGITS =
  "222222222222223022222222222240222222202222222222222202222222222320230222020322222223222222222222222222223222222022220222222222222222222232222220202422002022200222222";

const currencyTable: ReadonlyMap<string, number> = new Map(
  Array.from({ length: CURRENCIES.length / 3 }, (_, i) => [
    CURRENCIES.slice(i * 3, i * 3 + 3),
    Number(DIGITS[i]),
  ]),
);

export const ISO_4217_CURRENCY_COUNT = currencyTable.size;

export function isKnownCurrencyCode(code: string): boolean {
  return currencyTable.has(code);
}

export function currencyDigitsOrUndefined(currencyCode: string): number | undefined {
  return currencyTable.get(currencyCode);
}

/** ISO-4217 minor-unit digits. Throws for anything other than a known uppercase code. */
export function currencyDigits(currencyCode: string): number {
  const digits = currencyTable.get(currencyCode);
  if (digits === undefined) throw new Error("Invalid ISO-4217 currency code");
  return digits;
}

/** Exact decimal string for an amount in the currency's minor units. */
export function formatMinorUnits(amount: number, currencyCode: string): string {
  const digits = currencyDigits(currencyCode);
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError("Discount amount must be a non-negative safe integer");
  }
  const value = BigInt(amount);
  if (!digits) return String(value);
  const scale = 10n ** BigInt(digits);
  return `${value / scale}.${String(value % scale).padStart(digits, "0")}`;
}

/** The one decimal-money grammar: webhook parsing and the shared converter must both accept exactly this. */
export const DECIMAL_MONEY_RE = /^(\d{1,16})(?:\.(\d{1,6}))?$/;
const EXACT_DECIMAL_MONEY_RE = /^(\d+)(?:\.(\d+))?$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type ExactDecimalMoneyError =
  "invalid_currency" | "invalid_format" | "fractional_minor_unit" | "overflow";

export type ExactDecimalMoneyResult =
  | { readonly ok: true; readonly minorUnits: number }
  | { readonly ok: false; readonly reason: ExactDecimalMoneyError };

/**
 * Exact decimal-string to integer minor-unit conversion using BigInt arithmetic.
 * Matches `crates/convert-kernel/src/shopify_abi.rs::minor_units` (`^\d+(?:\.\d+)?$`):
 * accepts trailing zeros past the currency's ISO-4217 exponent, rejects any non-zero
 * sub-minor-unit digit, and rejects magnitudes past `Number.MAX_SAFE_INTEGER`.
 * Returns a structured failure reason so callers can map each case to their contract error type.
 */
export function parseExactDecimalMoneyResult(
  raw: string,
  currencyCode: string,
): ExactDecimalMoneyResult {
  const digits = currencyDigitsOrUndefined(currencyCode);
  if (digits === undefined) return { ok: false, reason: "invalid_currency" };
  if (typeof raw !== "string") return { ok: false, reason: "invalid_format" };
  const match = EXACT_DECIMAL_MONEY_RE.exec(raw);
  if (!match) return { ok: false, reason: "invalid_format" };
  const whole = match[1]!;
  const frac = match[2] ?? "";
  const extra = frac.slice(digits);
  if (/[1-9]/.test(extra)) return { ok: false, reason: "fractional_minor_unit" };
  const kept = frac.slice(0, digits).padEnd(digits, "0");
  const significant = (whole.replace(/^0+/, "") + kept).replace(/^0+/, "");
  if (significant.length > 16) return { ok: false, reason: "overflow" };
  const minor = significant === "" ? 0n : BigInt(significant);
  if (minor > MAX_SAFE_BIGINT) return { ok: false, reason: "overflow" };
  return { ok: true, minorUnits: Number(minor) };
}

/** Exact decimal-string to integer minor-unit conversion without floating-point drift, or undefined. */
export function parseExactDecimalToMinorUnits(
  raw: string,
  currencyCode: string,
): number | undefined {
  const result = parseExactDecimalMoneyResult(raw, currencyCode);
  return result.ok ? result.minorUnits : undefined;
}

/**
 * Exact decimal-string to integer minor-unit conversion without floating-point drift.
 * Strict mode (default) accepts trailing zeros past the currency's exponent (Commerce emits
 * "3500.0" for JPY) and rejects any non-zero extra precision. `roundHalfUp` rounds instead.
 */
export function parseDecimalMoneyToMinorUnits(
  raw: string,
  currencyCode: string,
  options?: { readonly roundHalfUp?: boolean },
): number | undefined {
  const digits = currencyDigitsOrUndefined(currencyCode);
  if (digits === undefined) return undefined;
  const match = DECIMAL_MONEY_RE.exec(raw);
  if (!match) return undefined;
  const whole = match[1] ?? "0";
  const frac = match[2] ?? "";
  const roundHalfUp = options?.roundHalfUp === true;
  if (!roundHalfUp && frac.length > 4) return undefined;
  const extra = frac.slice(digits);
  if (!roundHalfUp && !/^0*$/.test(extra)) return undefined;
  const kept = frac.slice(0, digits).padEnd(digits, "0");
  let minor = BigInt(whole) * 10n ** BigInt(digits) + BigInt(kept === "" ? "0" : kept);
  if (roundHalfUp && extra !== "" && extra.charCodeAt(0) >= 53) minor += 1n;
  if (minor > MAX_SAFE_BIGINT) return undefined;
  return Number(minor);
}
