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
} from "./types.ts";

const endpoints = [
  "eval_ruleset_json",
  "eval_discounts_json",
  "assign_bucket_json",
  "compute_lift_json",
] as const;
type Endpoint = (typeof endpoints)[number];
type Abi = Record<Endpoint, (ptr: number, len: number) => bigint> & {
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
  readonly telemetry: Readonly<{
    wasmEntries: number;
    wasmSuccesses: number;
    fallbackCalls: number;
  }>;
  [call]<T>(endpoint: Endpoint, input: unknown, reference?: () => T): T;
}
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function safeAmount(_key: string, value: unknown) {
  if (typeof value === "number" && !Number.isSafeInteger(value))
    throw new RangeError("Discount amounts and quantities must be safe integers");
  return value;
}

function invoke(
  abi: Abi,
  endpoint: Endpoint,
  input: unknown,
  telemetry: { wasmEntries: number },
): unknown {
  const check = endpoint === "eval_discounts_json" ? safeAmount : undefined;
  const bytes = encoder.encode(
    JSON.stringify(input, (key, value: unknown) => {
      if (typeof value !== "number") return value;
      if (!Number.isFinite(value)) throw new RangeError("Kernel numbers must be finite");
      if (
        endpoint === "compute_lift_json" &&
        key !== "weight" &&
        key !== "srmAlpha" &&
        !Number.isSafeInteger(value)
      )
        throw new RangeError("Lift counts and amounts must be safe integers");
      return check ? check(key, value) : value;
    }),
  );
  const ptr = abi.alloc(bytes.length) >>> 0;
  let trapped = false;
  try {
    new Uint8Array(abi.memory.buffer, ptr, bytes.length).set(bytes);
    telemetry.wasmEntries++;
    const packed = BigInt.asUintN(64, abi[endpoint](ptr, bytes.length));
    const start = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    try {
      const result: unknown = JSON.parse(
        decoder.decode(new Uint8Array(abi.memory.buffer, start, len)),
        check,
      );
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

async function instantiate(bytes?: Uint8Array | ArrayBuffer) {
  const source = bytes ?? (await import("./node-wasm.ts")).readKernelBytes();
  const buffer =
    source instanceof Uint8Array && !(source.buffer instanceof ArrayBuffer)
      ? new Uint8Array(source)
      : source;
  const { instance } = await WebAssembly.instantiate(buffer as BufferSource);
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
  let poisoned = false;
  if (mode !== "ts") {
    try {
      loaded = await instantiate(bytes);
    } catch (error) {
      if (mode === "wasm") throw error;
      loadError = error;
    }
  }
  const abi = loaded?.abi;
  const telemetry = { wasmEntries: 0, wasmSuccesses: 0, fallbackCalls: 0 };
  return {
    backend: abi ? "wasm" : "ts",
    kernelVersion: loaded?.version ?? null,
    loadError,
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
