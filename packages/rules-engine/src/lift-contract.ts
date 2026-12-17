import type { LiftInput, LiftResult, SampleSizeInput, SampleSizeResult } from "./types.ts";
import {
  computeExperimentLiftWasm,
  computeSampleSizeWasm,
  type ConvertKernel,
} from "./wasm-loader.ts";

/**
 * Versioned lift-math contract shared across the Archway Estate. Every formula (Wilson/Newcombe CI, pooled z-test,
 * SRM chi-square, Beta-Binomial win probability, Welch t-test, sample size) lives in the Rust kernel; this module
 * only validates the contract version and delegates, so no consumer ever re-implements the math.
 */
export const LIFT_CONTRACT_VERSION = "1.0.0" as const;

export type LiftContractVersion = typeof LIFT_CONTRACT_VERSION;

export type LiftContractRequest = LiftInput & { readonly contractVersion: LiftContractVersion };

export interface LiftContractResponse {
  readonly contractVersion: LiftContractVersion;
  readonly result: LiftResult;
}

export type SampleSizeContractRequest = SampleSizeInput & {
  readonly contractVersion: LiftContractVersion;
};

export interface SampleSizeContractResponse {
  readonly contractVersion: LiftContractVersion;
  readonly result: SampleSizeResult;
}

function assertContractVersion(request: { readonly contractVersion: unknown }): void {
  if (request.contractVersion !== LIFT_CONTRACT_VERSION) {
    throw new RangeError(
      `Unsupported lift contractVersion ${JSON.stringify(request.contractVersion)}; expected "${LIFT_CONTRACT_VERSION}"`,
    );
  }
}

export function evaluateLiftContract(
  kernel: ConvertKernel,
  request: LiftContractRequest,
): LiftContractResponse {
  assertContractVersion(request);
  const { contractVersion: _version, ...input } = request;
  return {
    contractVersion: LIFT_CONTRACT_VERSION,
    result: computeExperimentLiftWasm(kernel, input),
  };
}

export function computeSampleSizeContract(
  kernel: ConvertKernel,
  request: SampleSizeContractRequest,
): SampleSizeContractResponse {
  assertContractVersion(request);
  const { contractVersion: _version, ...input } = request;
  return {
    contractVersion: LIFT_CONTRACT_VERSION,
    // The union's `never` members survive rest-destructuring; the shape is exactly SampleSizeInput.
    result: computeSampleSizeWasm(kernel, input as SampleSizeInput),
  };
}
