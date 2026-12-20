import { evaluateCartTransformWasm } from "@archwayai/convert-rules-engine";
import { afterEach, expect, it, vi } from "vitest";
import { wasm } from "../src/wasm.ts";

const input = {
  cart: {
    digits: 2,
    lines: [{ lineId: "l", variantId: "v", quantity: 1, unitPriceCents: 100 }],
  },
  rules: [],
};

// This package's tsconfig carries no WebAssembly typings; the runtime global is always present in Node.
const { RuntimeError } = (
  globalThis as unknown as { WebAssembly: { RuntimeError: new (message: string) => Error } }
).WebAssembly;

afterEach(() => {
  vi.restoreAllMocks();
});

it("re-instantiates the shared kernel synchronously on the call after a trap", () => {
  expect(evaluateCartTransformWasm(wasm, input)).toEqual({ operations: [] });
  const entries = wasm.telemetry.wasmEntries;
  expect(entries).toBeGreaterThan(0);

  // Any WebAssembly RuntimeError inside a kernel call poisons the instance, exactly like a real trap.
  vi.spyOn(TextDecoder.prototype, "decode").mockImplementationOnce(() => {
    throw new RuntimeError("unreachable");
  });
  expect(() => evaluateCartTransformWasm(wasm, input)).toThrow(RuntimeError);

  // The next call runs on a fresh instance (its telemetry starts over) instead of failing as poisoned.
  expect(evaluateCartTransformWasm(wasm, input)).toEqual({ operations: [] });
  expect(wasm.poisoned).toBe(false);
  expect(wasm.backend).toBe("wasm");
  expect(wasm.telemetry.wasmEntries).toBe(1);
  expect(evaluateCartTransformWasm(wasm, input)).toEqual({ operations: [] });
  expect(wasm.telemetry.wasmEntries).toBe(2);
});
