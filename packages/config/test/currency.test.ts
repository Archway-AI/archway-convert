import { describe, expect, it } from "vitest";
import {
  ISO_4217_CURRENCY_COUNT,
  currencyDigits,
  currencyDigitsOrUndefined,
  formatMinorUnits,
  isKnownCurrencyCode,
  parseDecimalMoneyToMinorUnits,
  parseExactDecimalMoneyResult,
  parseExactDecimalToMinorUnits,
} from "../src/currency.ts";

describe("ISO-4217 currency table", () => {
  it("holds the 165 codes shared with the Rust kernel", () => {
    expect(ISO_4217_CURRENCY_COUNT).toBe(165);
  });

  it.each([
    ["USD", 2],
    ["JPY", 0],
    ["KRW", 0],
    ["VND", 0],
    ["BHD", 3],
    ["KWD", 3],
    ["OMR", 3],
    ["TND", 3],
    ["JOD", 3],
    ["CLF", 4],
    ["UYW", 4],
    ["IDR", 2],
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
    expect(formatMinorUnits(Number.MAX_SAFE_INTEGER, "USD")).toBe("90071992547409.91");
    expect(formatMinorUnits(Number.MAX_SAFE_INTEGER, "JPY")).toBe("9007199254740991");
    expect(() => formatMinorUnits(-1, "USD")).toThrow(RangeError);
    expect(() => formatMinorUnits(1.5, "USD")).toThrow(RangeError);
  });
});

describe("parseDecimalMoneyToMinorUnits", () => {
  it.each([
    ["12.34", "USD", 1234],
    ["19.99", "USD", 1999],
    ["0", "USD", 0],
    ["0.00", "USD", 0],
    ["3500", "JPY", 3500],
    ["50000", "KRW", 50000],
    ["250000", "VND", 250000],
    ["1.005", "BHD", 1005],
    ["12.345", "KWD", 12345],
    ["35.855", "OMR", 35855],
    ["4.500", "TND", 4500],
    ["9.999", "JOD", 9999],
    ["1.0000", "CLF", 10000],
    ["2.3456", "UYW", 23456],
    ["12.50", "IDR", 1250],
    ["1200.25", "HUF", 120025],
    ["4000.10", "COP", 400010],
  ])("strict %s %s -> %i", (raw, code, minor) => {
    expect(parseDecimalMoneyToMinorUnits(raw, code)).toBe(minor);
    expect(parseExactDecimalToMinorUnits(raw, code)).toBe(minor);
  });

  it("allows trailing zeros past the exponent but not other precision (strict)", () => {
    expect(parseDecimalMoneyToMinorUnits("3500.0", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.00", "JPY")).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.5", "JPY")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12.345", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("1.005", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("35.855", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12.340", "USD")).toBe(1234);
  });

  it("rounds half up without binary float drift when asked", () => {
    const opts = { roundHalfUp: true } as const;
    // Float-drift traps: in IEEE-754, 1.005 * 100 = 100.49999999999999 and 35.855 * 100 = 3585.4999999999995.
    expect(parseDecimalMoneyToMinorUnits("1.005", "USD", opts)).toBe(101);
    expect(parseDecimalMoneyToMinorUnits("35.855", "USD", opts)).toBe(3586);
    expect(parseDecimalMoneyToMinorUnits("19.99", "USD", opts)).toBe(1999);
    expect(parseDecimalMoneyToMinorUnits("12.345", "USD", opts)).toBe(1235);
    expect(parseDecimalMoneyToMinorUnits("12.344", "USD", opts)).toBe(1234);
    expect(parseDecimalMoneyToMinorUnits("3500", "JPY", opts)).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.00", "JPY", opts)).toBe(3500);
    expect(parseDecimalMoneyToMinorUnits("3500.50", "JPY", opts)).toBe(3501);
    expect(parseDecimalMoneyToMinorUnits("12.345", "KWD", opts)).toBe(12345);
    expect(parseDecimalMoneyToMinorUnits("1.00005", "CLF", opts)).toBe(10001);
    expect(parseDecimalMoneyToMinorUnits("12.345", "IDR", opts)).toBe(1235);
    expect(parseDecimalMoneyToMinorUnits("90071992547409.915", "USD", opts)).toBeUndefined();
  });

  it("rejects unknown currencies, malformed input and unsafe magnitudes", () => {
    expect(parseDecimalMoneyToMinorUnits("1.00", "XXX")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("1.00", "usd")).toBeUndefined();
    for (const raw of ["", "-1", "-0.01", "1.", ".5", "1e3", "0x10", "1,00", "12.3456789"]) {
      expect(parseDecimalMoneyToMinorUnits(raw, "USD", { roundHalfUp: true }), raw).toBeUndefined();
    }
    expect(parseDecimalMoneyToMinorUnits("12.34567", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("90071992547409.91", "USD")).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseDecimalMoneyToMinorUnits("90071992547409.92", "USD")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("9007199254740991", "JPY")).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseDecimalMoneyToMinorUnits("9007199254740992", "JPY")).toBeUndefined();
    expect(parseDecimalMoneyToMinorUnits("12345678901234567", "USD")).toBeUndefined();
  });
});

describe("parseExactDecimalMoneyResult / parseExactDecimalToMinorUnits", () => {
  it.each([
    ["USD", "19.99", 1999],
    ["USD", "0.25000000", 25],
    ["USD", "0000000000000000000019.99", 1999],
    ["USD", "0", 0],
    ["USD", "0.000000", 0],
    ["USD", "90071992547409.91", Number.MAX_SAFE_INTEGER],
    ["JPY", "9007199254740991", Number.MAX_SAFE_INTEGER],
    ["JPY", "3500.00000", 3500],
    ["KRW", "50000.0", 50000],
    ["VND", "125000", 125000],
    ["BHD", "1.005", 1005],
    ["KWD", "35.855", 35855],
    ["KWD", "9007199254740.991", Number.MAX_SAFE_INTEGER],
    ["OMR", "0.001000", 1],
    ["TND", "12.345", 12345],
    ["JOD", "7.5", 7500],
    ["CLF", "900719925474.0991", Number.MAX_SAFE_INTEGER],
    ["UYW", "1.000100", 10001],
    ["IDR", "15000.50", 1500050],
    ["HUF", "1200.25", 120025],
    ["COP", "4000.10", 400010],
  ] as const)("parses %s %s -> %i exactly", (code, raw, expected) => {
    expect(parseExactDecimalMoneyResult(raw, code)).toEqual({ ok: true, minorUnits: expected });
    expect(parseExactDecimalToMinorUnits(raw, code)).toBe(expected);
  });

  it("classifies every failure mode deterministically", () => {
    expect(parseExactDecimalMoneyResult("1.00", "ZZZ")).toEqual({
      ok: false,
      reason: "invalid_currency",
    });
    expect(parseExactDecimalMoneyResult("1.00", "usd")).toEqual({
      ok: false,
      reason: "invalid_currency",
    });
    for (const raw of ["", "-1", "-0", "1.", ".5", "1e2", "0x10", " 1.00", "1.00 ", "1,000"]) {
      expect(parseExactDecimalMoneyResult(raw, "USD"), raw).toEqual({
        ok: false,
        reason: "invalid_format",
      });
    }
    for (const [code, raw] of [
      ["USD", "1.005"],
      ["USD", "35.855"],
      ["USD", String(0.1 + 0.2)],
      ["JPY", "100.5"],
      ["KRW", "1.0001"],
      ["KWD", "1.0005"],
      ["CLF", "1.00001"],
      ["IDR", "10.005"],
    ] as const) {
      expect(parseExactDecimalMoneyResult(raw, code), `${code} ${raw}`).toEqual({
        ok: false,
        reason: "fractional_minor_unit",
      });
    }
    for (const [code, raw] of [
      ["USD", "90071992547409.92"],
      ["JPY", "9007199254740992"],
      ["KWD", "9007199254740.992"],
      ["CLF", "900719925474.0992"],
      ["USD", "9".repeat(100)],
    ] as const) {
      expect(parseExactDecimalMoneyResult(raw, code), `${code} ${raw}`).toEqual({
        ok: false,
        reason: "overflow",
      });
    }
  });
});
