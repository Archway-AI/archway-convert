import { readFileSync } from "node:fs";

export function readKernelBytes() {
  return readFileSync(new URL("../wasm/convert_kernel.wasm", import.meta.url));
}
