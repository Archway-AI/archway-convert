import {
  compileConvertKernelModule,
  instantiateConvertKernelSync,
  type ConvertKernel,
} from "@archwayai/convert-rules-engine";

// Both synchronous function adapters share the validated full kernel, compiled once per process.
const module = await compileConvertKernelModule();
let current = instantiateConvertKernelSync(module);

/** The live instance; one a trap has poisoned is replaced synchronously from the compiled module. */
function live(): ConvertKernel {
  if (current.poisoned) current = instantiateConvertKernelSync(module);
  return current;
}

/**
 * The shared kernel. Every property read, including the call entry point, resolves against the live instance, so the
 * call after a trap transparently runs on a fresh instance instead of failing as poisoned.
 */
export const wasm: ConvertKernel = new Proxy(current, {
  get(_target, property) {
    const kernel = live();
    const value: unknown = Reflect.get(kernel, property, kernel);
    return typeof value === "function" ? value.bind(kernel) : value;
  },
});
