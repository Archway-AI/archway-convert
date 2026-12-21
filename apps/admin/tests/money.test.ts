import { describe, expect, it } from "vitest";
import { formatMinorUnits, formatMinorUnitsMoney } from "../src/money";

it("names minor units when the currency is unknown", () => {
  expect([0, 1, 5000].map(formatMinorUnits)).toEqual([
    "0 minor units",
    "1 minor unit",
    "5,000 minor units",
  ]);
});

describe("formatMinorUnitsMoney", () => {
  it.each([
    [1234, "USD", "$12.34"],
    [3500, "JPY", "¥3,500"],
    [12345, "KWD", "KWD 12.345"],
    [1250, "IDR", "IDR 12.50"],
    [10000, "CLF", "CLF 1.0000"],
  ])("formats %i %s at its ISO-4217 exponent", (minor, currency, expected) => {
    expect(formatMinorUnitsMoney(minor, currency).replace(/ /g, " ")).toBe(expected);
  });

  it("signs lifts and falls back to two digits for unknown codes", () => {
    expect(formatMinorUnitsMoney(250, "USD", true)).toBe("+$2.50");
    expect(formatMinorUnitsMoney(-250, "USD", true)).toBe("-$2.50");
    expect(formatMinorUnitsMoney(250, "ZZZ").replace(/ /g, " ")).toBe("ZZZ 2.50");
  });

  it("formats Number.MAX_SAFE_INTEGER minor units without float drift", () => {
    expect(formatMinorUnitsMoney(Number.MAX_SAFE_INTEGER, "USD")).toBe("$90,071,992,547,409.91");
    expect(formatMinorUnitsMoney(Number.MAX_SAFE_INTEGER, "KWD").replace(/\u00a0/g, " ")).toBe(
      "KWD 9,007,199,254,740.991",
    );
    expect(formatMinorUnitsMoney(-Number.MAX_SAFE_INTEGER, "USD", true)).toBe(
      "-$90,071,992,547,409.91",
    );
  });

  it("formats fractional negative AOV lifts and signs tiny negatives", () => {
    expect(formatMinorUnitsMoney(-250.5, "USD", true)).toBe("-$2.51");
    expect(formatMinorUnitsMoney(-0.4, "USD", true)).toBe("$0.00");
    expect(formatMinorUnitsMoney(-1, "JPY", true)).toBe("-¥1");
  });
});
