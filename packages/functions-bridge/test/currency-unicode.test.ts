import { describe, expect, it } from "vitest";
import {
  compileCartTransformManifest,
  compileDiscountRulesToFunctionManifest,
  currencyDigits,
  formatMinorUnits,
} from "../src/index.ts";

describe("ISO-4217 minor units", () => {
  it("follows Table A.1, never ICU display digits", () => {
    for (const code of ["IDR", "HUF", "COP", "AFN", "ALL", "USD", "EUR"])
      expect(currencyDigits(code), code).toBe(2);
    for (const code of ["JPY", "KRW", "UYI", "VND", "ISK", "CLP"])
      expect(currencyDigits(code), code).toBe(0);
    for (const code of ["KWD", "BHD", "TND"]) expect(currencyDigits(code), code).toBe(3);
    for (const code of ["CLF", "UYW"]) expect(currencyDigits(code), code).toBe(4);
  });
  it("rejects anything but a known uppercase code", () => {
    for (const code of ["", "usd", "US", "USDX", "ZZZ", "XXX", " USD"])
      expect(() => currencyDigits(code), code).toThrow("Invalid ISO-4217 currency code");
  });
  it("formats exact decimals", () => {
    expect(formatMinorUnits(1000, "IDR")).toBe("10.00");
    expect(formatMinorUnits(1250, "KWD")).toBe("1.250");
    expect(formatMinorUnits(12345, "CLF")).toBe("1.2345");
    expect(formatMinorUnits(500, "JPY")).toBe("500");
  });
});

describe("well-formed Unicode", () => {
  const bundle = (message: string) =>
    compileDiscountRulesToFunctionManifest(
      [{ type: "free_shipping", key: "s", message, currencyCode: "USD", thresholdCents: 1 }],
      "shopify_function",
    );
  it("rejects lone surrogates and accepts supplementary-plane characters", () => {
    expect(() => bundle("\ud800")).toThrow();
    expect(() => bundle("x\udc00")).toThrow();
    expect(bundle("😀").rules[0]).toMatchObject({ message: "😀" });
  });
  it("applies to cart transform identifiers and attributes", () => {
    const rule = (variantId: string) =>
      ({
        type: "line_update",
        variantId,
        pricing: { percentOfEligibleSubtotalBps: 1 },
      }) as const;
    expect(() => compileCartTransformManifest([rule("\ud800")])).toThrow();
    expect(compileCartTransformManifest([rule("😀")]).rules).toHaveLength(1);
  });
});
