import { evaluateRuleset } from "./evaluator.ts";
import { assignExperimentBucket } from "./bucketing.ts";
import type {
  Ruleset,
  EvaluationContext,
  EvaluationResult,
  DiscountInput,
  DiscountResult,
  BucketAssignmentInput,
  BucketAssignment,
  LiftInput,
  LiftResult,
  SampleSizeInput,
  SampleSizeResult,
} from "./types.ts";
import {
  computeNetMarginLift,
  type NetMarginInput,
  type NetMarginLiftResult,
} from "./net-margin.ts";

const endpoints = [
  "eval_ruleset_json",
  "eval_discounts_json",
  "assign_bucket_json",
  "compute_lift_json",
  "compute_sample_size_json",
  "eval_cart_transform_json",
] as const;
/** Exports a kernel may lack (older or stripped builds); calling one that is missing throws. */
const optionalEndpoints = ["compute_net_margin_lift_json"] as const;
type RequiredEndpoint = (typeof endpoints)[number];
type Endpoint = RequiredEndpoint | (typeof optionalEndpoints)[number];
type Abi = Record<RequiredEndpoint, (ptr: number, len: number) => bigint> &
  Partial<Record<(typeof optionalEndpoints)[number], (ptr: number, len: number) => bigint>> & {
    memory: WebAssembly.Memory;
    alloc: (len: number) => number;
    dealloc: (ptr: number, len: number) => void;
    kernel_version: () => bigint;
  };
export type KernelMode = "auto" | "wasm" | "ts";
const call = Symbol("kernel call");
export interface ConvertKernel {
  readonly backend: "wasm" | "ts";
  readonly kernelVersion: bigint | null;
  readonly loadError?: unknown;
  /** True once a trap has poisoned the instance; load a new one. */
  readonly poisoned?: boolean;
  readonly telemetry: Readonly<{
    wasmEntries: number;
    wasmSuccesses: number;
    fallbackCalls: number;
  }>;
  [call]<T>(endpoint: Endpoint, input: unknown, reference?: () => T): T;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
let defaultModulePromise: Promise<WebAssembly.Module> | undefined;

const MAX_KERNEL_INPUT_DEPTH = 64;

function validateKernelNumbers(value: unknown, endpoint: Endpoint, key = "", depth = 0): void {
  if (depth > MAX_KERNEL_INPUT_DEPTH) {
    throw new RangeError("Kernel input exceeds maximum nesting depth");
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("Kernel numbers must be finite");
    if (
      (endpoint === "eval_discounts_json" ||
        endpoint === "eval_cart_transform_json" ||
        (endpoint === "compute_sample_size_json" && key === "dailyTraffic")) &&
      !Number.isSafeInteger(value)
    ) {
      throw new RangeError("Amounts and quantities must be safe integers");
    }
    if (
      (endpoint === "compute_lift_json" || endpoint === "compute_net_margin_lift_json") &&
      key !== "weight" &&
      key !== "srmAlpha" &&
      key !== "minWinProbability" &&
      !Number.isSafeInteger(value)
    ) {
      throw new RangeError("Lift counts and amounts must be safe integers");
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      validateKernelNumbers(value[i], endpoint, "", depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const prop of Object.keys(record)) {
    validateKernelNumbers(record[prop], endpoint, prop, depth + 1);
  }
}

function validateIntegerOutput(value: unknown): void {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError("Amounts and quantities must be safe integers");
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      validateIntegerOutput(value[i]);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const prop of Object.keys(record)) {
    validateIntegerOutput(record[prop]);
  }
}

function invoke(
  abi: Abi,
  endpoint: Endpoint,
  input: unknown,
  telemetry: { wasmEntries: number },
): unknown {
  // Validate numbers in JS first so JSON.stringify/JSON.parse use V8's fast C++ path without replacer/reviver deopts.
  const entry = abi[endpoint];
  if (typeof entry !== "function") throw new Error(`Kernel does not export ${endpoint}`);
  validateKernelNumbers(input, endpoint);
  const bytes = encoder.encode(JSON.stringify(input));
  const ptr = abi.alloc(bytes.length) >>> 0;
  let trapped = false;
  try {
    new Uint8Array(abi.memory.buffer, ptr, bytes.length).set(bytes);
    telemetry.wasmEntries++;
    const packed = BigInt.asUintN(64, entry(ptr, bytes.length));
    const start = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    try {
      const result: unknown = JSON.parse(
        decoder.decode(new Uint8Array(abi.memory.buffer, start, len)),
      );
      if (
        endpoint === "eval_discounts_json" ||
        endpoint === "eval_cart_transform_json" ||
        endpoint === "compute_sample_size_json"
      ) {
        validateIntegerOutput(result);
      }
      if (!result || typeof result !== "object") throw new Error("Invalid kernel response");
      if ("error" in result) throw new Error(String(result.error));
      return result;
    } finally {
      abi.dealloc(start, len);
    }
  } catch (error) {
    trapped = error instanceof WebAssembly.RuntimeError;
    throw error;
  } finally {
    new Uint8Array(abi.memory.buffer, ptr, bytes.length).fill(0);
    if (!trapped) abi.dealloc(ptr, bytes.length);
  }
}

async function compileDefaultModule(): Promise<WebAssembly.Module> {
  if (!defaultModulePromise) {
    defaultModulePromise = import("./node-wasm.ts")
      .then((mod) => {
        const source = mod.readKernelBytes();
        const buffer =
          source instanceof Uint8Array && !(source.buffer instanceof ArrayBuffer)
            ? new Uint8Array(source)
            : source;
        return WebAssembly.compile(buffer as BufferSource);
      })
      .catch((error) => {
        defaultModulePromise = undefined;
        throw error;
      });
  }
  return defaultModulePromise;
}

/**
 * The validated full kernel compiled once per process. Pair it with `instantiateConvertKernelSync` to replace a
 * poisoned instance synchronously.
 */
export function compileConvertKernelModule(): Promise<WebAssembly.Module> {
  return compileDefaultModule();
}

async function instantiate(bytes?: Uint8Array | ArrayBuffer) {
  let instance: WebAssembly.Instance;
  if (bytes === undefined) {
    const mod = await compileDefaultModule();
    instance = await WebAssembly.instantiate(mod);
  } else {
    const buffer =
      bytes instanceof Uint8Array && !(bytes.buffer instanceof ArrayBuffer)
        ? new Uint8Array(bytes)
        : bytes;
    ({ instance } = await WebAssembly.instantiate(buffer as BufferSource));
  }
  return bindAbi(instance);
}

function bindAbi(instance: WebAssembly.Instance) {
  const exports = instance.exports;
  if (!(exports.memory instanceof WebAssembly.Memory))
    throw new Error("Invalid kernel export memory");
  for (const name of ["alloc", "dealloc", "kernel_version", ...endpoints]) {
    if (typeof exports[name] !== "function") throw new Error(`Invalid kernel export ${name}`);
  }
  const abi = exports as Abi;
  const version = abi.kernel_version();
  if (version !== 1n) throw new Error("Unsupported convert kernel ABI");
  return { abi, version };
}

export async function loadConvertKernelWasm(
  bytes?: Uint8Array | ArrayBuffer,
  mode: KernelMode = "auto",
): Promise<ConvertKernel> {
  let loaded: Awaited<ReturnType<typeof instantiate>> | undefined;
  let loadError: unknown;
  if (mode !== "ts") {
    try {
      loaded = await instantiate(bytes);
    } catch (error) {
      if (mode === "wasm") throw error;
      loadError = error;
    }
  }
  return createKernel(loaded, loadError);
}

/**
 * A fresh WASM kernel instantiated synchronously from a compiled module (see `compileConvertKernelModule`). Throws
 * if the module does not export the kernel ABI.
 */
export function instantiateConvertKernelSync(module: WebAssembly.Module): ConvertKernel {
  return createKernel(bindAbi(new WebAssembly.Instance(module)), undefined);
}

function createKernel(
  loaded: ReturnType<typeof bindAbi> | undefined,
  loadError: unknown,
): ConvertKernel {
  let poisoned = false;
  const abi = loaded?.abi;
  const telemetry = { wasmEntries: 0, wasmSuccesses: 0, fallbackCalls: 0 };
  return {
    backend: abi ? "wasm" : "ts",
    kernelVersion: loaded?.version ?? null,
    loadError,
    get poisoned() {
      return poisoned;
    },
    telemetry,
    [call]<T>(endpoint: Endpoint, input: unknown, reference?: () => T): T {
      if (!abi) {
        if (!reference) throw new Error("This operation requires the WASM kernel");
        telemetry.fallbackCalls++;
        return reference();
      }
      if (poisoned) throw new Error("WASM kernel poisoned after trap. Load a new instance.");
      try {
        const output = invoke(abi, endpoint, input, telemetry);
        telemetry.wasmSuccesses++;
        return output as T;
      } catch (error) {
        if (error instanceof WebAssembly.RuntimeError) poisoned = true;
        throw error;
      }
    },
  };
}

let sharedKernel: Promise<ConvertKernel> | undefined;

/**
 * One instantiated WASM kernel per process for hot callers, instead of a new instance (and linear memory) per
 * caller. A kernel poisoned by a trap is dropped and the next call instantiates a fresh one. Use
 * `loadConvertKernelWasm` where isolated per-instance telemetry is wanted.
 */
export async function getSharedConvertKernelWasm(): Promise<ConvertKernel> {
  if (!sharedKernel) {
    const created = loadConvertKernelWasm(undefined, "wasm");
    sharedKernel = created;
    created.catch(() => {
      if (sharedKernel === created) sharedKernel = undefined;
    });
  }
  const current = sharedKernel;
  const kernel = await current;
  if (kernel.poisoned) {
    if (sharedKernel === current) sharedKernel = undefined;
    return getSharedConvertKernelWasm();
  }
  return kernel;
}

export function evaluateRulesetWasm(
  kernel: ConvertKernel,
  ruleset: Ruleset,
  context: EvaluationContext,
): EvaluationResult {
  const start = performance.now();
  const result = kernel[call]("eval_ruleset_json", { ruleset, context }, () =>
    evaluateRuleset(ruleset, context),
  );
  return { ...result, evaluationTimeMs: performance.now() - start };
}
export function assignExperimentBucketWasm(
  kernel: ConvertKernel,
  input: BucketAssignmentInput,
): BucketAssignment {
  return kernel[call]("assign_bucket_json", input, () => assignExperimentBucket(input));
}
export function evaluateDiscountsWasm(kernel: ConvertKernel, input: DiscountInput): DiscountResult {
  return kernel[call]("eval_discounts_json", input);
}
export function computeExperimentLiftWasm(kernel: ConvertKernel, input: LiftInput): LiftResult {
  return kernel[call]("compute_lift_json", input);
}

export function computeSampleSizeWasm(
  kernel: ConvertKernel,
  input: SampleSizeInput,
): SampleSizeResult {
  return kernel[call]("compute_sample_size_json", input);
}
export function evaluateCartTransformWasm(
  kernel: ConvertKernel,
  input: { readonly cart: object; readonly rules: readonly object[] },
): { readonly operations: readonly unknown[] } {
  return kernel[call]("eval_cart_transform_json", input);
}

/**
 * Net incremental profit and margin lift per treatment (settled revenue minus discount cost and COGS, in exact
 * integer minor units), flagging value-destroying promos. Falls back to the TS reference on a TS-backend kernel.
 */
export function computeNetMarginLiftWasm(
  kernel: ConvertKernel,
  input: NetMarginInput,
): NetMarginLiftResult {
  return kernel[call]("compute_net_margin_lift_json", input, () => computeNetMarginLift(input));
}
export {
  computeNetMarginLift,
  type NetMarginArm,
  type NetMarginArmMetrics,
  type NetMarginGuardrailReason,
  type NetMarginGuardrails,
  type NetMarginInput,
  type NetMarginLiftResult,
  type NetMarginTreatmentMetrics,
} from "./net-margin.ts";
