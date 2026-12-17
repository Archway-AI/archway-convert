import { expect, it } from "vitest";
import {
  computeExperimentLiftWasm,
  computeSampleSizeWasm,
  loadConvertKernelWasm,
} from "../src/index.ts";

const arm = (variantKey: string, exposures: number, orders: number) => ({
  variantKey,
  exposures,
  orders,
  accepts: 0,
  revenueCents: 0,
});

it("computes deterministic posterior odds independently of sample guardrails", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const input = {
    control: arm("a", 3, 1),
    treatments: [arm("b", 3, 2), arm("c", 3, 0)],
    guardrails: { minExposuresPerArm: 3, minConversionsPerArm: 1, minWinProbability: 0.99 },
  };
  const result = computeExperimentLiftWasm(kernel, input);
  expect(computeExperimentLiftWasm(kernel, input)).toEqual(result);
  expect(result.treatments[0]?.bayesianWinProbability).toBeCloseTo(53 / 70, 11);
  expect(result.treatments[0]).toMatchObject({ guardrailsPassed: true, guardrailReasons: [] });
  expect(result.treatments[1]).toMatchObject({
    guardrailsPassed: false,
    guardrailReasons: ["insufficient_treatment_conversions"],
  });
  expect(() =>
    computeExperimentLiftWasm(kernel, {
      ...input,
      guardrails: { minWinProbability: 1.1 },
    }),
  ).toThrow(/minWinProbability/);
});

it("reports all sample quality failures in order and handles empty arms", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const input = {
    control: arm("a", 100, 0),
    treatments: [arm("b", 0, 0)],
    guardrails: { minExposuresPerArm: 101, minConversionsPerArm: 1 },
  };
  expect(computeExperimentLiftWasm(kernel, input).treatments[0]).toMatchObject({
    guardrailsPassed: false,
    guardrailReasons: [
      "srm_detected",
      "insufficient_control_exposures",
      "insufficient_treatment_exposures",
      "insufficient_control_conversions",
      "insufficient_treatment_conversions",
    ],
  });
  expect(
    computeExperimentLiftWasm(kernel, { control: arm("a", 0, 0), treatments: input.treatments })
      .treatments[0],
  ).toMatchObject({
    bayesianWinProbability: 0.5,
    guardrailsPassed: true,
    guardrailReasons: [],
  });
});

it("plans a weighted two-sided experiment with an equivalent relative or absolute MDE", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  const input = { baselineRate: 0.1, dailyTraffic: 1000, controlWeight: 25, treatmentWeight: 75 };
  const result = computeSampleSizeWasm(kernel, { ...input, mdeAbsolute: 0.02 });
  expect(result).toEqual({
    controlExposures: 2600,
    treatmentExposures: 7800,
    totalExposures: 10400,
    estimatedDays: 11,
  });
  expect(
    computeSampleSizeWasm(kernel, { ...input, mdeRelative: 0.2, power: 0.8, alpha: 0.05 }),
  ).toEqual(result);
  expect(
    computeSampleSizeWasm(kernel, { ...input, mdeRelative: 0.2, power: 0.9 }).totalExposures,
  ).toBeGreaterThan(result.totalExposures);
  for (const invalid of [
    { power: 1 },
    { power: 0.5 },
    { power: 0.15 },
    { alpha: 0 },
    { dailyTraffic: 0 },
    { dailyTraffic: 0.1 },
    { controlWeight: 0 },
    { baselineRate: 0 },
  ]) {
    expect(() =>
      computeSampleSizeWasm(kernel, { ...input, mdeAbsolute: 0.02, ...invalid }),
    ).toThrow();
  }
});
