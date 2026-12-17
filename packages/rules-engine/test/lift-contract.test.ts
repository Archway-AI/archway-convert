import { expect, it } from "vitest";
import {
  LIFT_CONTRACT_VERSION,
  computeExperimentLiftWasm,
  computeSampleSizeContract,
  computeSampleSizeWasm,
  evaluateLiftContract,
  loadConvertKernelWasm,
  type LiftContractRequest,
  type SampleSizeContractRequest,
} from "../src/index.ts";

const arm = (variantKey: string, exposures: number, orders: number, revenueCents: number) => ({
  variantKey,
  exposures,
  orders,
  accepts: Math.floor(orders / 2),
  revenueCents,
});

it("pins the contract version", () => {
  expect(LIFT_CONTRACT_VERSION).toBe("1.0.0");
});

it("wraps Wilson/Newcombe CI and the pooled z-test with Rust fixture parity", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const body = { control: arm("a", 1000, 100, 100000), treatments: [arm("b", 1000, 150, 180000)] };
  const out = evaluateLiftContract(kernel, { contractVersion: "1.0.0", ...body });
  expect(out.contractVersion).toBe("1.0.0");
  expect(out.result).toEqual(computeExperimentLiftWasm(kernel, body));
  const b = out.result.treatments[0];
  expect(b?.zScore).toBeCloseTo(3.3806170189140663, 12);
  expect(b?.pValue).toBeCloseTo(0.000723232716430194, 12);
  expect(b?.conversionLiftCI95[0]).toBeCloseTo(0.02104619704533231, 12);
  expect(b?.isStatisticallySignificant).toBe(true);
  expect(out.result.srmDetected).toBe(false);
  expect(out.result.srmPValue).toBeCloseTo(1, 12);
});

it("reports SRM from the chi-square test", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const out = evaluateLiftContract(kernel, {
    contractVersion: "1.0.0",
    control: arm("a", 80, 0, 0),
    treatments: [arm("b", 20, 0, 0)],
  });
  expect(out.result.srmDetected).toBe(true);
  expect(out.result.srmPValue).toBeCloseTo(1.9731752900754e-9, 12);
  expect(out.result.treatments[0]?.guardrailReasons).toEqual(["srm_detected"]);
});

it("returns the exact Beta-Binomial win probability", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const out = evaluateLiftContract(kernel, {
    contractVersion: "1.0.0",
    control: arm("a", 3, 1, 0),
    treatments: [arm("b", 3, 2, 0)],
  });
  expect(out.result.treatments[0]?.bayesianWinProbability).toBeCloseTo(53 / 70, 11);
});

it("computes the Welch AOV comparison from order totals", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const out = evaluateLiftContract(kernel, {
    contractVersion: "1.0.0",
    control: { ...arm("a", 10, 4, 400), orderTotalsCents: [90, 100, 110, 100] },
    treatments: [{ ...arm("b", 10, 4, 600), orderTotalsCents: [140, 150, 160, 150] }],
  });
  const t = out.result.treatments[0];
  expect(t?.aovLiftCents).toBeCloseTo(50, 12);
  expect(t?.aovLiftPValue).not.toBeNull();
  expect(t?.aovLiftPValue ?? 1).toBeLessThan(0.001);
  expect(t?.aovLiftCI95Cents?.[0] ?? 0).toBeGreaterThan(0);
});

it("matches the Rust sample-size vectors", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const relative = computeSampleSizeContract(kernel, {
    contractVersion: "1.0.0",
    baselineRate: 0.1,
    mdeRelative: 0.2,
  });
  expect(relative).toEqual({
    contractVersion: "1.0.0",
    result: { controlExposures: 3841, treatmentExposures: 3841, totalExposures: 7682 },
  });
  const weighted = {
    baselineRate: 0.1,
    mdeAbsolute: 0.02,
    controlWeight: 25,
    treatmentWeight: 75,
    dailyTraffic: 1000,
  };
  const out = computeSampleSizeContract(kernel, { contractVersion: "1.0.0", ...weighted });
  expect(out.result).toEqual({
    controlExposures: 2600,
    treatmentExposures: 7800,
    totalExposures: 10400,
    estimatedDays: 11,
  });
  expect(out.result).toEqual(computeSampleSizeWasm(kernel, weighted));
});

it("rejects unsupported or missing contract versions before touching the kernel", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const lift = { control: arm("a", 10, 1, 100), treatments: [arm("b", 10, 1, 100)] };
  for (const contractVersion of ["2.0.0", "1.0", "", undefined, 1]) {
    expect(() =>
      evaluateLiftContract(kernel, { ...lift, contractVersion } as unknown as LiftContractRequest),
    ).toThrow(/Unsupported lift contractVersion/);
    expect(() =>
      computeSampleSizeContract(kernel, {
        baselineRate: 0.1,
        mdeRelative: 0.2,
        contractVersion,
      } as unknown as SampleSizeContractRequest),
    ).toThrow(/Unsupported lift contractVersion/);
  }
});

it("propagates kernel validation errors for a supported version", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  expect(() =>
    computeSampleSizeContract(kernel, {
      contractVersion: "1.0.0",
      baselineRate: 0.1,
      mdeRelative: 0.2,
      power: 1,
    }),
  ).toThrow();
});
