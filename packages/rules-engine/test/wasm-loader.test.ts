import { afterEach, expect, it, vi } from "vitest";
import {
  computeExperimentLiftWasm,
  evaluateRulesetWasm,
  loadConvertKernelWasm,
} from "../src/index.ts";
import type { LiftArm } from "../src/index.ts";

const control: LiftArm = {
  variantKey: "control",
  exposures: 10,
  orders: 2,
  accepts: 1,
  revenueCents: 300,
  weight: undefined,
};
const input = { control, treatments: [{ ...control, variantKey: "test" }], srmAlpha: undefined };

it("rejects non-finite inputs and unsafe lift integers before counting entries", async () => {
  const kernel = await loadConvertKernelWasm(undefined, "wasm");
  for (const value of [NaN, Infinity, -Infinity]) {
    expect(() =>
      evaluateRulesetWasm(
        kernel,
        { id: "x", name: "x", version: 1, enabled: true, rules: [] },
        { cart: { lines: [], currencyCode: "USD", subtotalCents: value } },
      ),
    ).toThrow(RangeError);
    expect(() => computeExperimentLiftWasm(kernel, { ...input, srmAlpha: value })).toThrow(
      RangeError,
    );
  }
  for (const key of [
    "exposures",
    "orders",
    "accepts",
    "revenueCents",
    "sumSquaredRevenueCents",
    "orderTotalsCents",
  ]) {
    for (const value of [0.25, Number.MAX_SAFE_INTEGER + 1]) {
      const arm = { ...control, [key]: key === "orderTotalsCents" ? [100, value] : value };
      expect(() => computeExperimentLiftWasm(kernel, { ...input, control: arm })).toThrow(
        RangeError,
      );
    }
  }
  expect(kernel.telemetry).toEqual({ wasmEntries: 0, wasmSuccesses: 0, fallbackCalls: 0 });
  computeExperimentLiftWasm(kernel, { ...input, srmAlpha: 0.01 });
  expect(kernel.telemetry.wasmEntries).toBe(1);
});

afterEach(() => {
  vi.restoreAllMocks();
});
const endpoint = () => 0n;
function fakeExports() {
  return {
    memory: new WebAssembly.Memory({ initial: 1 }),
    alloc: () => 100,
    dealloc: vi.fn(),
    kernel_version: () => 1n,
    eval_ruleset_json: endpoint,
    eval_discounts_json: endpoint,
    assign_bucket_json: endpoint,
    compute_lift_json: endpoint,
    compute_sample_size_json: endpoint,
    eval_cart_transform_json: endpoint,
  };
}

function stubModule(exports: WebAssembly.Exports) {
  const runtime: {
    instantiate(bytes: BufferSource): Promise<WebAssembly.WebAssemblyInstantiatedSource>;
  } = WebAssembly;
  return vi.spyOn(runtime, "instantiate").mockResolvedValue({ instance: { exports }, module: {} });
}

it.each(Object.keys(fakeExports()))(
  "rejects missing %s on load and surfaces fallback errors",
  async (name) => {
    const exports: WebAssembly.Exports = fakeExports();
    delete exports[name];
    stubModule(exports);
    const bytes = new Uint8Array();
    await expect(loadConvertKernelWasm(bytes, "wasm")).rejects.toThrow(name);
    const fallback = await loadConvertKernelWasm(bytes);
    expect(fallback.backend).toBe("ts");
    expect(fallback.kernelVersion).toBeNull();
    expect(fallback.loadError).toBeInstanceOf(Error);
  },
);

it.each(["alloc", "compute_lift_json", "dealloc"] as const)(
  "retires the instance when %s traps without further deallocation",
  async (name) => {
    const abi = fakeExports();
    const trap = vi.fn(() => {
      throw new WebAssembly.RuntimeError("trap");
    });
    const instantiate = stubModule({ ...abi, [name]: trap });
    const bytes = new Uint8Array(1);
    const kernel = await loadConvertKernelWasm(bytes);
    expect(() => computeExperimentLiftWasm(kernel, input)).toThrow(WebAssembly.RuntimeError);
    expect(() => computeExperimentLiftWasm(kernel, input)).toThrow(/poisoned/);
    expect(trap).toHaveBeenCalledOnce();
    expect(abi.dealloc).not.toHaveBeenCalled();
    expect(kernel.telemetry.wasmEntries).toBe(name === "alloc" ? 0 : 1);
    expect(instantiate.mock.calls[0]?.[0]).toBe(bytes);
  },
);
