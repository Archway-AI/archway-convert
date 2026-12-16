import { expectTypeOf, it } from "vitest";
import {
  compileDiscountRulesToFunctionManifest,
  type Allocation,
  type CommerceFunctionOutput,
  type DiscountRule,
  type Gift,
  type ShopifyFunctionOutput,
} from "../src/index.ts";
it("limits compiler targets and requires a reward", () => {
  expectTypeOf<Parameters<typeof compileDiscountRulesToFunctionManifest>[1]>().toEqualTypeOf<
    "commerce_wasm" | "shopify_function"
  >();
  expectTypeOf<{
    type: "bundle";
    key: string;
    currencyCode: string;
    variantIds: string[];
    message: string;
  }>().not.toExtend<DiscountRule>();
});
it("exports the public output contracts", () => {
  expectTypeOf<CommerceFunctionOutput["allocations"]>().toEqualTypeOf<Allocation[]>();
  expectTypeOf<CommerceFunctionOutput["autoAddGifts"]>().toEqualTypeOf<Gift[]>();
  expectTypeOf<
    ShopifyFunctionOutput["operations"][number]["productDiscountsAdd"]["selectionStrategy"]
  >().toEqualTypeOf<"FIRST" | "ALL">();
});
