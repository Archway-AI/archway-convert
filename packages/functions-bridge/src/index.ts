import type { CartContext } from "@archwayai/convert-rules-engine";
import {
  evaluateDiscounts,
  formatCommerceFunctionOutput,
  formatShopifyFunctionOutput,
  type CommerceFunctionOutput,
  type KernelEvaluator,
  type ShopifyFunctionOutput,
} from "./evaluate.ts";
import { parseFunctionManifest, type FunctionManifest } from "./manifest.ts";
export * from "./manifest.ts";
export * from "./evaluate.ts";
export {
  evaluateKernelDiscount,
  type Gift,
  type KernelDiscountInput,
  type KernelDiscountOutput,
  type KernelLine,
  type KernelLineFilter,
  type KernelOffer,
  type KernelRule,
  type KernelTier,
} from "./kernel.ts";

export function commerceInput(manifest: FunctionManifest, cart: CartContext) {
  return { module: "src/functions/host.wasm", manifest, cart } as const;
}
export function runCommerceFunction(
  input: ReturnType<typeof commerceInput>,
  kernel?: KernelEvaluator,
): CommerceFunctionOutput {
  const manifest = parseFunctionManifest(input.manifest);
  if (input.module !== "src/functions/host.wasm" || manifest.target !== "commerce_wasm")
    throw new Error("Invalid Commerce target");
  return formatCommerceFunctionOutput(evaluateDiscounts(manifest, input.cart, kernel));
}
export function runShopifyFunction(
  input: FunctionManifest,
  cart: CartContext,
  kernel?: KernelEvaluator,
): ShopifyFunctionOutput {
  const manifest = parseFunctionManifest(input);
  if (manifest.target !== "shopify_function") throw new Error("Invalid Shopify target");
  return formatShopifyFunctionOutput(evaluateDiscounts(manifest, cart, kernel), cart.currencyCode);
}
