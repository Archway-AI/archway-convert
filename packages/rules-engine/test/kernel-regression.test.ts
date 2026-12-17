import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  computeExperimentLiftWasm,
  evaluateDiscountsWasm,
  loadConvertKernelWasm,
} from "../src/wasm-loader.ts";

const bytes = readFileSync(new URL("../wasm/convert_kernel.wasm", import.meta.url));

it("handles null ABI buffers without consuming allocator state", async () => {
  const { instance } = await WebAssembly.instantiate(bytes);
  const abi = instance.exports as {
    dealloc: (ptr: number, len: number) => void;
    eval_discounts_json: (ptr: number, len: number) => bigint;
    memory: WebAssembly.Memory;
  };
  for (const [length, error] of [
    [1, "invalid_pointer"],
    [0, "invalid_json"],
  ] as const) {
    const packed = abi.eval_discounts_json(0, length);
    const ptr = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const result = new TextDecoder().decode(new Uint8Array(abi.memory.buffer, ptr, len));
    abi.dealloc(ptr, len);
    expect(JSON.parse(result)).toEqual({ error });
  }
  abi.dealloc(0, 1);
});

const kernel = await loadConvertKernelWasm(bytes, "wasm");

const line = (id: string, price: number) => ({
  lineId: id,
  productId: id,
  variantId: id,
  quantity: 2,
  unitPriceCents: price,
});

it("keeps profitable bundles when cheaper lines are added", () => {
  const result = evaluateDiscountsWasm(kernel, {
    cart: { currencyCode: "usd", lines: [line("cheap", 1000), line("premium", 5000)] },
    discount: {
      type: "bundle",
      currencyCode: "USD",
      quantity: 2,
      fixedPriceCents: 4000,
      maxUsesPerOrder: 1,
    },
  });
  expect(result.allocations).toEqual([{ lineId: "premium", discountCents: 6000 }]);
});

it("reports Welch inference for order totals and aggregated squares", () => {
  const arm = { exposures: 2, orders: 2, accepts: 0 };
  const result = computeExperimentLiftWasm(kernel, {
    control: { ...arm, variantKey: "a", revenueCents: 400, orderTotalsCents: [100, 300] },
    treatments: [{ ...arm, variantKey: "b", revenueCents: 800, sumSquaredRevenueCents: 340000 }],
  });
  const treatment = result.treatments[0]!;
  // t = sqrt(2), df = 2
  expect(treatment.aovLiftPValue).toBeCloseTo(1 - Math.SQRT1_2, 8);
  expect(treatment.rpsLiftPValue).toEqual(treatment.aovLiftPValue);
  expect(treatment.aovLiftCI95Cents?.[0]).toBeCloseTo(-408.486984, 4);
  expect(treatment.conversionLiftCI95[0]).toBeLessThan(0);
});

const arm = (variantKey: string, exposures: number, weight: number) => ({
  variantKey,
  exposures,
  weight,
  orders: 0,
  accepts: 0,
  revenueCents: 0,
});

it("preserves subnormal weights and flags extreme sample imbalance", () => {
  expect(
    computeExperimentLiftWasm(kernel, {
      control: arm("a", 1, 1e-320),
      treatments: [arm("b", 50, 50), arm("c", 25, 25), arm("d", 25, 25)],
    }),
  ).toMatchObject({ srmDetected: true, srmPValue: 0 });
});
