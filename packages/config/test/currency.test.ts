import { describe, expect, it } from "vitest";
import {
  ISO_4217_CURRENCY_COUNT,
  currencyDigits,
  currencyDigitsOrUndefined,
  formatMinorUnits,
  isKnownCurrencyCode,
  parseDecimalMoneyToMinorUnits,
} from "../src/currency.ts";

describe("ISO-4217 currency table", () => {
  it("holds the 165 codes shared with the Rust kernel", () => {
    expect(ISO_4217_CURRENCY_COUNT).toBe(165);
  });

  it.each([
    ["USD", 2],
    ["JPY", 0],
    ["KWD", 3],
    ["IDR", 2],
    ["CLF", 4],
    ["HUF", 2],
    ["COP", 2],
  ])("%s has %i minor-unit digits", (code, digits) => {
    expect(currencyDigits(code)).toBe(digits);
    expect(currencyDigitsOrUndefined(code)).toBe(digits);
    expect(isKnownCurrencyCode(code)).toBe(true);
  });

  it("rejects unknown and non-uppercase codes", () => {
    for (const code of ["usd", "XXX", "US", "USDD", ""]) {
      expect(isKnownCurrencyCode(code)).toBe(false);
      expect(currencyDigitsOrUndefined(code)).toBeUndefined();
      expect(() => currencyDigits(code)).toThrow("Invalid ISO-4217 currency code");
    }
  });

  it("formats minor units exactly", () => {
    expect(formatMinorUnits(1234, "USD")).toBe("12.34");
    expect(formatMinorUnits(3500, "JPY")).toBe("3500");
    expect(formatMinorUnits(12345, "KWD")).toBe("12.345");
    expect(formatMinorUnits(10000, "CLF")).toBe("1.0000");
    expect(formatMinorUnits(1000, "IDR")).toBe("10.00");
    expect(() => formatMinorUnits(-1, "USD")).toThrow(RangeError);
    expect(() => formatMinorUnits(1.5, "USD")).toThrow(RangeError);
  });
});

describe("parseDecimalMoneyToMinorUnits", () => {
  it.each([
    ["12.34", "USD", 1234],
    ["3500", "JPY", 3500],
    ["12.345", "KWD", 12345],
    ["1.0000", "CLF", 10000],
    ["12.50", "IDR", 1250],
  ])("strict %s %s -> %i", (raw, code, minor) => {
    expect(parseDecimalMoneyToMinorUnits(raw, code)).toBe(minor);
  });

  it("allows trailing zeros past the exponent but not other precision (strict)", () => {
    expect(parseDecimalMoneyToMinorUnits("3500.0", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.00", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.5", "JPY")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12.345", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12.340", "USD")).toBe(1234);
  });

  it("rounds half up when asked", () => {
    const opts = { roundHalfUp: true } as const;
    expect(parseDecimalMoneyToMinorUnits("12.345", "USD", opts)).toBe(1235);
    expect(parseDecimalMoneyToMinorUnits("12.344", "USD", opts)).toBe(1234);
    expect(parseDecimalMoneyToMinorUnits("3500", "JPY", opts)).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.00", "JPY", opts)).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.50", "JPY", opts)).toBe(3501);
    expect(parseDecimalMoneyToMinorUnits("12.345", "KWD", opts)).toBe(12345);
    expect(parseDecimalMoneyToMinorUnits("1.00005", "CLF", opts)).toBe(10001);
    expect(parseDecimalMoneyToMinorUnits("12.345", "IDR", opts)).toBe(1235);
  });

  it("rejects unknown currencies, malformed input and unsafe magnitudes", () => {
    expect(parseDecimalMoneyToMinorUnits("1.00", "XXX")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("1.00", "usd")).toBeUndefined();
    for (const raw of ["", "-1", "1.", ".5", "1e3", "1,00", "12.3456789"]) {
      expect(parseDecimalMoneyToMinorUnits(raw, "USD", { roundHalfUp: true }), raw).toBeUndefined();
    }
    expect(parseDecimalMoneyToMinorUnits("12.34567", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("90071992547409.91", "USD")).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseDecimalMoneyToMinorUnits("90071992547409.92", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12345678901234567", "USD")).toBeUndefined();
  });
});
