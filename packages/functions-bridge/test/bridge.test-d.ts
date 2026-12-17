import { expectTypeOf, it } from "vitest";
import {
  compileDiscountRulesToFunctionManifest,
  type Allocation,
  type CommerceFunctionOutput,
  type DiscountRule,
  type Gift,
  type ProductOperation,
  type OrderOperation,
  type ShopifyFunctionOutput,
  type ShopifyDeliveryFunctionOutput,
  type KernelRule,
  type ShopifyDiscountSyncPlan,
  planShopifyDiscountSync,
  runShopifyDeliveryFunction,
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
  expectTypeOf<ProductOperation["productDiscountsAdd"]["selectionStrategy"]>().toEqualTypeOf<
    "FIRST" | "ALL"
  >();
});
it("types delivery and order operations separately", () => {
  expectTypeOf<ShopifyFunctionOutput["operations"][number]>().toEqualTypeOf<
    ProductOperation | OrderOperation
  >();
  expectTypeOf(runShopifyDeliveryFunction).returns.toEqualTypeOf<ShopifyDeliveryFunctionOutput>();
  expectTypeOf(planShopifyDiscountSync).returns.toEqualTypeOf<ShopifyDiscountSyncPlan>();
  expectTypeOf<{
    type: "free_shipping";
    thresholdCents: number;
    currencyCode: string;
    excludedVariantIds: readonly string[];
    excludedTags: readonly string[];
    combinesWith: { productDiscounts: true };
  }>().toExtend<KernelRule>();
});
