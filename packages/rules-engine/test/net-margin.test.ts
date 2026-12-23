import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  computeExperimentLiftWasm,
  computeNetMarginLift,
  computeNetMarginLiftWasm,
  loadConvertKernelWasm,
  type NetMarginArm,
  type NetMarginInput,
  type NetMarginLiftResult,
} from "../src/index.ts";
import { chiSquareTail, divRoundHalfAwayFromZero, erfc } from "../src/net-margin.ts";

const kernel = await loadConvertKernelWasm(undefined, "wasm");
const tsKernel = await loadConvertKernelWasm(undefined, "ts");

function arm(
  variantKey: string,
  exposures: number,
  orders: number,
  grossRevenueCents: number,
  refundedCents = 0,
  discountCostCents = 0,
  cogsCents = 0,
  extra: Partial<NetMarginArm> = {},
): NetMarginArm {
  return {
    variantKey,
    currencyCode: "USD",
    exposures,
    orders,
    grossRevenueCents,
    refundedCents,
    discountCostCents,
    cogsCents,
    ...extra,
  };
}

/** Integers, booleans, strings and nulls must match exactly; floats to a few ulps (exp may differ by one ulp). */
function expectParity(wasm: unknown, reference: unknown, path = "$"): void {
  if (typeof wasm === "number" && typeof reference === "number" && !Number.isInteger(wasm)) {
    const scale = Math.max(Math.abs(wasm), Math.abs(reference), 1e-300);
    expect(Math.abs(wasm - reference) / scale, path).toBeLessThan(1e-13);
    return;
  }
  if (Array.isArray(wasm) && Array.isArray(reference)) {
    expect(reference.length, path).toBe(wasm.length);
    wasm.forEach((v, i) => expectParity(v, reference[i], `${path}[${i}]`));
    return;
  }
  if (wasm && typeof wasm === "object" && reference && typeof reference === "object") {
    expect(Object.keys(reference).toSorted(), path).toEqual(Object.keys(wasm).toSorted());
    for (const key of Object.keys(wasm)) {
      expectParity(
        (wasm as Record<string, unknown>)[key],
        (reference as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
    }
    return;
  }
  expect(reference, path).toEqual(wasm);
}

/** The raw WASM ABI, skipping the loader's pre-validation, so the kernel's own error reason is visible. */
const raw = await (async () => {
  const bytes = readFileSync(new URL("../wasm/convert_kernel.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(bytes);
  const abi = instance.exports as {
    alloc: (size: number) => number;
    dealloc: (ptr: number, len: number) => void;
    compute_net_margin_lift_json: (ptr: number, len: number) => bigint;
    memory: WebAssembly.Memory;
  };
  return (input: unknown): unknown => {
    const body = new TextEncoder().encode(JSON.stringify(input));
    const ptr = abi.alloc(body.length);
    new Uint8Array(abi.memory.buffer, ptr, body.length).set(body);
    const packed = abi.compute_net_margin_lift_json(ptr, body.length);
    abi.dealloc(ptr, body.length);
    const start = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const json = new TextDecoder().decode(new Uint8Array(abi.memory.buffer, start, len));
    abi.dealloc(start, len);
    return JSON.parse(json);
  };
})();

/** The kernel's own reason (raw ABI) and the direct TS reference's reason must be identical. */
function kernelAndReferenceFail(input: unknown): string {
  const reference = errorOf(() => computeNetMarginLift(input as NetMarginInput));
  expect(raw(input)).toEqual({ error: reference });
  expect(reference).not.toBe("no error");
  return reference;
}

function both(input: NetMarginInput): NetMarginLiftResult {
  const wasm = computeNetMarginLiftWasm(kernel, input);
  expectParity(wasm, computeNetMarginLift(input));
  expectParity(wasm, computeNetMarginLiftWasm(tsKernel, input));
  return wasm;
}

function errorOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "no error";
}

function bothFail(input: unknown): string {
  const wasm = errorOf(() => computeNetMarginLiftWasm(kernel, input as NetMarginInput));
  expect(errorOf(() => computeNetMarginLift(input as NetMarginInput))).toBe(wasm);
  expect(wasm).not.toBe("no error");
  return wasm;
}

describe("computeNetMarginLift", () => {
  it("scores exact integer ledgers and flags a promo that buys gross revenue at a net loss", () => {
    const result = both({
      control: arm("control", 1000, 100, 1_000_000, 50_000, 0, 400_000),
      treatments: [arm("promo", 1000, 120, 1_100_000, 60_000, 150_000, 480_000)],
    });
    expect(result.currencyCode).toBe("USD");
    expect(result.control).toMatchObject({
      settledRevenueCents: 950_000,
      netContributionCents: 550_000,
      marginBps: 5789,
      netProfitPerExposureCents: 550,
    });
    const [promo] = result.treatments;
    expect(promo).toMatchObject({
      settledRevenueCents: 1_040_000,
      netContributionCents: 410_000,
      marginBps: 3942,
      projectedIncrementalNetProfitCents: -140_000,
      valueDestroying: true,
      guardrailsPassed: false,
      guardrailReasons: ["value_destroying"],
    });
    expect(promo!.grossLiftPct).toBeCloseTo(10, 12);
    expect(promo!.netProfitLiftCentsPerExposure).toBeCloseTo(-140, 12);
  });

  it("catches value-destroying BOGO and GWP promos that win on vanity gross lift", () => {
    const bogo = both({
      control: arm("control", 2000, 100, 500_000, 10_000, 0, 200_000),
      treatments: [arm("bogo", 2000, 110, 650_000, 15_000, 160_000, 330_000)],
    }).treatments[0]!;
    expect(bogo.grossLiftPct).toBeCloseTo(30, 12);
    expect(bogo).toMatchObject({
      valueDestroying: true,
      projectedIncrementalNetProfitCents: -145_000,
    });

    const gwp = both({
      control: arm("control", 5000, 250, 2_500_000, 0, 0, 1_250_000),
      treatments: [arm("gwp", 5000, 300, 2_400_000, 0, 0, 1_500_000)],
    }).treatments[0]!;
    expect(gwp.conversionLiftAbs).toBeGreaterThan(0);
    expect(gwp.grossLiftPct).toBeLessThan(0);
    expect(gwp.valueDestroying).toBe(true);

    // The gross lift kernel calls the BOGO a clear revenue winner.
    const gross = computeExperimentLiftWasm(kernel, {
      control: {
        variantKey: "control",
        exposures: 2000,
        orders: 100,
        accepts: 0,
        revenueCents: 500_000,
      },
      treatments: [
        { variantKey: "bogo", exposures: 2000, orders: 110, accepts: 0, revenueCents: 650_000 },
      ],
    }).treatments[0]!;
    expect(gross.rpsLiftCents).toBeGreaterThan(0);
  });

  it("keeps over-refunded arms negative and exact", () => {
    const result = both({
      control: arm("control", 10, 2, 1000, 1500, 100, 200),
      treatments: [arm("t", 10, 2, 1000)],
    });
    expect(result.control).toMatchObject({
      settledRevenueCents: -500,
      netContributionCents: -800,
      marginBps: null,
    });
    expect(result.treatments[0]!.netProfitLiftPct).toBeCloseTo(225, 12);
  });

  it("is neutral with zero exposures", () => {
    const result = both({
      control: arm("control", 0, 0, 0),
      treatments: [arm("t", 0, 0, 0)],
    });
    expect(result).toMatchObject({ srmDetected: false, srmPValue: null });
    expect(result.treatments[0]).toMatchObject({
      grossLiftPct: null,
      projectedIncrementalNetProfitCents: null,
      probNetProfitPositive: null,
      valueDestroying: false,
      guardrailReasons: ["missing_exposures"],
    });
  });

  it("warns on sample ratio mismatch with the gross kernel's p-value", () => {
    const result = both({
      control: arm("control", 80, 0, 0),
      treatments: [arm("t", 20, 0, 0)],
    });
    const gross = computeExperimentLiftWasm(kernel, {
      control: { variantKey: "control", exposures: 80, orders: 0, accepts: 0, revenueCents: 0 },
      treatments: [{ variantKey: "t", exposures: 20, orders: 0, accepts: 0, revenueCents: 0 }],
    });
    expect(result.srmDetected).toBe(true);
    expect(result.srmPValue!).toBeCloseTo(gross.srmPValue!, 15);
    expect(result.treatments[0]!.guardrailReasons).toEqual(["srm_detected"]);
    // Weighted 20/80 holdout split at its expected ratio is not a mismatch.
    const weighted = both({
      control: arm("control", 2000, 0, 0, 0, 0, 0, { weight: 20 }),
      treatments: [arm("t", 8000, 0, 0, 0, 0, 0, { weight: 80 })],
    });
    expect(weighted.srmDetected).toBe(false);
    both({
      control: arm("c", 100, 0, 0),
      treatments: [arm("a", 100, 0, 0), arm("b", 160, 0, 0), arm("d", 90, 0, 0)],
    });
  });

  it("uses supplied variance, the conservative fallback, and the win-probability guardrail", () => {
    const control = arm("control", 1000, 100, 100_000, 0, 0, 40_000);
    const treatment = arm("t", 1000, 100, 110_000, 0, 0, 40_000);
    const fallback = both({ control, treatments: [treatment] }).treatments[0]!;
    expect(fallback.varianceSource).toBe("order_fallback");
    const supplied = both({
      control: { ...control, sumSquaredNetContributionCents: 100 * 600 * 600 },
      treatments: [{ ...treatment, sumSquaredNetContributionCents: 100 * 700 * 700 }],
      guardrails: { minWinProbability: 0.85 },
    }).treatments[0]!;
    expect(supplied.varianceSource).toBe("supplied");
    expect(supplied.probNetProfitPositive!).toBeGreaterThan(fallback.probNetProfitPositive!);
    expect(supplied.guardrailsPassed).toBe(true);
    const strict = both({
      control,
      treatments: [treatment],
      guardrails: { minExposuresPerArm: 1001, minConversionsPerArm: 101, minWinProbability: 0.999 },
    }).treatments[0]!;
    expect(strict.guardrailReasons).toEqual([
      "insufficient_control_exposures",
      "insufficient_treatment_exposures",
      "insufficient_control_conversions",
      "insufficient_treatment_conversions",
      "below_min_win_probability",
    ]);
  });

  it("holds parity across a sweep of randomized ledgers", () => {
    let seed = 42;
    const next = (max: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % (max + 1);
    };
    for (let i = 0; i < 300; i++) {
      const random = (key: string) => {
        const exposures = next(5000);
        const orders = Math.min(next(400), exposures);
        const gross = orders === 0 ? 0 : next(5_000_000);
        return arm(
          key,
          exposures,
          orders,
          gross,
          orders === 0 ? 0 : next(gross + 100_000),
          orders === 0 ? 0 : next(400_000),
          orders === 0 ? 0 : next(3_000_000),
        );
      };
      both({
        control: random("control"),
        treatments: [random("a"), random("b")],
        guardrails: { minWinProbability: 0.9, minConversionsPerArm: 5 },
      });
    }
  });

  it("rejects mixed currencies and malformed amounts identically, fail-closed", () => {
    const ok = (): NetMarginInput => ({
      control: arm("c", 10, 1, 100),
      treatments: [arm("t", 10, 1, 100)],
    });
    expect(
      bothFail({ ...ok(), treatments: [{ ...arm("t", 10, 1, 100), currencyCode: "EUR" }] }),
    ).toBe("currency_mismatch");
    expect(bothFail({ ...ok(), control: arm("c", 10, 0, 0, 0, 0, 5) })).toBe(
      "Invalid net margin arm",
    );
    expect(bothFail({ ...ok(), control: arm("t", 10, 1, 100) })).toBe("Duplicate arm variantKey");
    expect(bothFail({ ...ok(), control: { ...arm("c", 10, 1, 100), currencyCode: "usd" } })).toBe(
      "currencyCode must be an ISO 4217 code",
    );
    expect(bothFail({ ...ok(), treatments: [] })).toBe("At least one treatment is required");
    expect(
      bothFail({
        control: arm("c", 10, 1, 100, 0, 0, 0, { weight: 50 }),
        treatments: [arm("t", 10, 1, 100, 0, 0, 0, { weight: 40 })],
      }),
    ).toBe("Arm weights must sum to 100");
    expect(
      bothFail({
        ...ok(),
        control: arm("c", 10, 1, 100, 0, 0, 0, { sumSquaredNetContributionCents: 999 }),
      }),
    ).toBe("Invalid squared net contribution");
    expect(bothFail({ ...ok(), srmAlpha: 1 })).toMatch(/srmAlpha/);
    expect(bothFail({ ...ok(), guardrails: { minWinProbability: 2 } })).toMatch(
      /minWinProbability/,
    );
    const { cogsCents: _cogs, ...missing } = arm("c", 10, 1, 100);
    expect(bothFail({ ...ok(), control: missing })).toBe("Invalid net margin input");
    // The loader rejects negative, fractional and unsafe integers before entering WASM.
    expect(bothFail({ ...ok(), control: arm("c", 10, 1, -1) })).toBe("Invalid net margin input");
    for (const bad of [1.5, 2 ** 53]) {
      expect(() =>
        computeNetMarginLiftWasm(kernel, { ...ok(), control: arm("c", 10, 1, 100, 0, 0, bad) }),
      ).toThrow(/safe integers/);
      expect(() =>
        computeNetMarginLift({ ...ok(), control: arm("c", 10, 1, 100, 0, 0, bad) }),
      ).toThrow();
    }
    expect(() =>
      computeNetMarginLiftWasm(kernel, { ...ok(), control: arm("c", 10, 1, Number.NaN) }),
    ).toThrow(/finite/);
  });

  it("keeps every integer output inside the safe range or refuses", () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(
      bothFail({
        control: arm("c", max, 1, 0, max, max, max),
        treatments: [arm("t", 10, 1, 100)],
      }),
    ).toBe("Net margin amounts exceed safe integer range");
    const result = both({
      control: arm("c", max, max, max),
      treatments: [arm("t", max, max, max, 0, max, 0)],
    });
    expect(result.control.netContributionCents).toBe(max);
    expect(result.treatments[0]).toMatchObject({
      netContributionCents: 0,
      projectedIncrementalNetProfitCents: -max,
      marginBps: 0,
    });
  });
});

const supplied = (key: string, squares: number, exposures = 1000, net = 60_000) =>
  arm(key, exposures, 100, net + 40_000, 0, 0, 40_000, {
    sumSquaredNetContributionCents: squares,
  });

const projected = (control: NetMarginArm, treatment: NetMarginArm) =>
  both({ control, treatments: [treatment] }).treatments[0]!.projectedIncrementalNetProfitCents;

describe("computeNetMarginLift review regressions", () => {
  it("fails closed on an impossible supplied second moment instead of reporting certainty", () => {
    const treatment = supplied("t", 100 * 700 * 700, 1000, 70_000);
    // n * sum(x^2) < (sum x)^2: a negative sample variance.
    expect(
      kernelAndReferenceFail({ control: supplied("c", 3_599_999), treatments: [treatment] }),
    ).toBe("Invalid squared net contribution");
    expect(bothFail({ control: supplied("c", 3_599_999), treatments: [treatment] })).toBe(
      "Invalid squared net contribution",
    );
    // n * sum(x^2) == (sum x)^2 with 900 non-converting exposures is still impossible: it used to yield p = 1.
    expect(
      kernelAndReferenceFail({ control: supplied("c", 3_600_000), treatments: [treatment] }),
    ).toBe("Invalid squared net contribution");
    // The tightest feasible second moment keeps a positive variance and a probability below one.
    const ok = both({ control: supplied("c", 100 * 600 * 600), treatments: [treatment] });
    expect(ok.treatments[0]!.probNetProfitPositive!).toBeLessThan(1);
    expect(ok.treatments[0]!.probNetProfitPositive!).toBeGreaterThan(0.5);
  });

  it("rounds a half-cent projected lift away from zero in both directions", () => {
    // 1 - 1 * 1 / 2 = 0.5 -> 1, and 1 - 1 * 3 / 2 = -0.5 -> -1.
    expect(projected(arm("c", 2, 1, 1), arm("t", 1, 1, 1))).toBe(1);
    expect(projected(arm("c", 2, 2, 3), arm("t", 1, 1, 1))).toBe(-1);
    // 2 - 3 * 1 / 2 = 0.5 -> 1, not 2 - round(1.5) = 0.
    expect(projected(arm("c", 2, 1, 1), arm("t", 3, 1, 2))).toBe(1);
  });

  it("guards an underflowed SRM expected count exactly like the gross lift kernel", () => {
    for (const treatmentExposures of [0, 1]) {
      const result = both({
        control: arm("c", 5, 0, 0, 0, 0, 0, { weight: 100 }),
        treatments: [arm("t", treatmentExposures, 0, 0, 0, 0, 0, { weight: 5e-324 })],
      });
      const gross = computeExperimentLiftWasm(kernel, {
        control: {
          variantKey: "c",
          exposures: 5,
          orders: 0,
          accepts: 0,
          revenueCents: 0,
          weight: 100,
        },
        treatments: [
          {
            variantKey: "t",
            exposures: treatmentExposures,
            orders: 0,
            accepts: 0,
            revenueCents: 0,
            weight: 5e-324,
          },
        ],
      });
      expect(Number.isNaN(result.srmPValue)).toBe(false);
      expect(result.srmPValue).toBe(gross.srmPValue);
      expect(result.srmDetected).toBe(gross.srmDetected);
      expect(result.srmDetected).toBe(treatmentExposures === 1);
    }
  });

  it("rejects unsafe guardrail counts with the kernel's reason", () => {
    for (const key of ["minExposuresPerArm", "minConversionsPerArm"] as const) {
      const input = (value: number): NetMarginInput => ({
        control: arm("c", 10, 1, 100),
        treatments: [arm("t", 10, 1, 100)],
        guardrails: { [key]: value },
      });
      expect(kernelAndReferenceFail(input(2 ** 53))).toBe(
        "Net margin counts and amounts must be safe integers",
      );
      // The loader also refuses before entering WASM.
      expect(() => computeNetMarginLiftWasm(kernel, input(2 ** 53))).toThrow(/safe integers/);
      both(input(Number.MAX_SAFE_INTEGER));
    }
    // Out-of-range arm amounts carry the same reason on both sides too.
    expect(
      kernelAndReferenceFail({
        control: arm("c", 10, 1, 100, 0, 0, 2 ** 53),
        treatments: [arm("t", 10, 1, 100)],
      }),
    ).toBe("Net margin counts and amounts must be safe integers");
  });
});

describe("computeNetMarginLift repeat buyers (convertingExposures)", () => {
  it("accepts one exposed subject placing two orders as one conversion in TS and WASM", () => {
    const input: NetMarginInput = {
      control: arm("c", 1, 0, 0),
      treatments: [
        arm("t", 1, 2, 20, 0, 0, 0, {
          convertingExposures: 1,
          sumSquaredNetContributionCents: 400,
        }),
      ],
    };
    const t = both(input).treatments[0]!;
    expect(raw(input)).not.toHaveProperty("error");
    expect(t).toMatchObject({ orders: 2, convertingExposures: 1, netContributionCents: 20 });
    expect(t.conversionRate).toBe(1);
    // Without the distinct-buyer count the backwards-compatible contract still refuses orders > exposures.
    expect(
      kernelAndReferenceFail({
        control: arm("c", 1, 0, 0),
        treatments: [arm("t", 1, 2, 20, 0, 0, 0, { sumSquaredNetContributionCents: 400 })],
      }),
    ).toBe("Invalid net margin arm");
  });

  it("does not let repeat purchases inflate conversion rate or conversion guardrails", () => {
    // 10 exposures, 2 distinct buyers placing 5 orders each: conversion is 0.2, not 1.0.
    const result = both({
      control: arm("c", 10, 2, 1000),
      treatments: [arm("t", 10, 10, 1000, 0, 0, 0, { convertingExposures: 2 })],
      guardrails: { minConversionsPerArm: 3 },
    });
    const t = result.treatments[0]!;
    expect(t.conversionRate).toBe(0.2);
    expect(t.conversionLiftAbs).toBe(0);
    expect(t.guardrailReasons).toEqual([
      "insufficient_control_conversions",
      "insufficient_treatment_conversions",
    ]);
    for (const [orders, buyers] of [
      [12, 11],
      [2, 3],
      [2, 0],
    ] as const) {
      expect(
        kernelAndReferenceFail({
          control: arm("c", 10, 2, 1000),
          treatments: [arm("t", 10, orders, 1000, 0, 0, 0, { convertingExposures: buyers })],
        }),
      ).toBe("Invalid net margin arm");
    }
  });

  it("fails closed on a second moment impossible for the distinct buyers", () => {
    // 2 buyers netting 1000 need sum(x^2) >= 500000, though 10 orders alone would allow 100000.
    const input = (squares: number): NetMarginInput => ({
      control: arm("c", 10, 2, 1000),
      treatments: [
        arm("t", 10, 10, 1000, 0, 0, 0, {
          convertingExposures: 2,
          sumSquaredNetContributionCents: squares,
        }),
      ],
    });
    expect(kernelAndReferenceFail(input(499_999))).toBe("Invalid squared net contribution");
    expect(bothFail(input(499_999))).toBe("Invalid squared net contribution");
    expect(both(input(500_000)).treatments[0]!.probNetProfitPositive).not.toBeNull();
  });
});

describe("numeric helpers", () => {
  it("rounds half away from zero", () => {
    expect(divRoundHalfAwayFromZero(5n, 2n)).toBe(3n);
    expect(divRoundHalfAwayFromZero(-5n, 2n)).toBe(-3n);
    expect(divRoundHalfAwayFromZero(4n, 3n)).toBe(1n);
    expect(divRoundHalfAwayFromZero(-4n, 3n)).toBe(-1n);
  });

  it("computes erfc and chi-square tails at known values", () => {
    expect(erfc(0)).toBe(1);
    expect(erfc(0.5)).toBeCloseTo(0.4795001221869535, 15);
    expect(erfc(1)).toBeCloseTo(0.15729920705028513, 15);
    expect(erfc(3) / 2.209049699858544e-5).toBeCloseTo(1, 12);
    expect(erfc(-1)).toBeCloseTo(1.8427007929497148, 15);
    expect(chiSquareTail(3.841458820694124, 1)).toBeCloseTo(0.05, 12);
    expect(chiSquareTail(5.991464547107979, 2)).toBeCloseTo(0.05, 12);
    expect(chiSquareTail(7.814727903251178, 3)).toBeCloseTo(0.05, 12);
  });
});
