import { loadConvertKernelWasm } from "@archwayai/convert-rules-engine";

// Both synchronous function adapters share the validated full kernel.
export const wasm = await loadConvertKernelWasm(undefined, "wasm");
