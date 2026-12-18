import { expect, it, vi } from "vitest";
import {
  computeExperimentLiftWasm,
  getSharedConvertKernelWasm,
  type LiftArm,
} from "../src/index.ts";

const control: LiftArm = {
  variantKey: "control",
  exposures: 10,
  orders: 2,
  accepts: 1,
  revenueCents: 300,
  weight: undefined,
};

it("drops a shared kernel poisoned by a trap and instantiates a fresh one on the next call", async () => {
  const exports = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    alloc: () => 100,
    dealloc: () => undefined,
    kernel_version: () => 1n,
    eval_ruleset_json: () => 0n,
    eval_discounts_json: () => 0n,
    assign_bucket_json: () => 0n,
    compute_lift_json: () => {
      throw new WebAssembly.RuntimeError("trap");
    },
    compute_sample_size_json: () => 0n,
    eval_cart_transform_json: () => 0n,
  };
  // The first (and only the first) instantiation is a kernel that traps on the lift endpoint.
  const instantiate = vi
    .spyOn(WebAssembly, "instantiate")
    .mockResolvedValueOnce({ exports } as unknown as WebAssembly.Instance);

  const first = await getSharedConvertKernelWasm();
  expect(await getSharedConvertKernelWasm()).toBe(first);
  expect(instantiate).toHaveBeenCalledTimes(1);

  const lift = { control, treatments: [{ ...control, variantKey: "t" }], srmAlpha: undefined };
  expect(() => computeExperimentLiftWasm(first, lift)).toThrow(WebAssembly.RuntimeError);
  expect(first.poisoned).toBe(true);

  const second = await getSharedConvertKernelWasm();
  expect(second).not.toBe(first);
  expect(second.poisoned).toBe(false);
  expect(instantiate).toHaveBeenCalledTimes(2);
  expect(computeExperimentLiftWasm(second, lift)).toBeDefined();
  expect(await getSharedConvertKernelWasm()).toBe(second);
  vi.restoreAllMocks();
});
