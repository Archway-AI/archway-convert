import { describe, expect, it } from "vitest";
import {
  compileDiscountRulesToFunctionManifest as compile,
  type DiscountRule,
} from "@archwayai/convert-functions-bridge";
import {
  cartLinesDiscountsGenerateRun as lines,
  cartDeliveryOptionsDiscountsGenerateRun as delivery,
  discountConfiguration,
  type ShopifyDeliveryOptionsInput,
} from "../src/index.ts";

const currencyCode = "USD";
const filters = { excludedVariantIds: ["wrap"], excludedTags: ["card"] };
const tier = {
  type: "tiered_spend",
  key: "subtotal",
  currencyCode,
  tiers: [
    { thresholdCents: 1000, label: "Save", rewardType: "percent_discount", discountPercent: 10 },
  ],
} as const;
const shipping = {
  type: "free_shipping",
  key: "shipping",
  thresholdCents: 1000,
  currencyCode,
  ...filters,
} as const;
function fixture(rule: DiscountRule, amount = "10.00"): ShopifyDeliveryOptionsInput {
  const manifest = compile([rule], "shopify_function");
  const config = discountConfiguration(manifest);
  const input = {
    discount: { metafield: { jsonValue: config } },
    cart: {
      cost: { subtotalAmount: { amount: amount === "9.99" ? "29.99" : "30.00", currencyCode } },
      deliveryGroups: [{ id: "A" }, { id: "B" }],
      lines: ["standard", "wrap", "voucher"].map((id, i) => ({
        id: "line-" + id,
        quantity: 1,
        cost: { amountPerQuantity: { amount: i === 0 ? amount : "10.00", currencyCode } },
        merchandise: {
          __typename: "ProductVariant",
          id,
          product: {
            id: "product-" + id,
            hasTags: config.tags.map((tag) => ({ tag, hasTag: i === 2 })),
            inCollections: [],
          },
        },
      })),
    },
  };
  return JSON.parse(JSON.stringify(input));
}
describe("Shopify discount function JSON", () => {
  it("limits filtered order tiers to eligible product lines", () => {
    const rule = { ...tier, ...filters, discountClass: "order" } as const;
    expect(lines(fixture(rule, "9.99"))).toEqual({ operations: [] });
    expect(lines(fixture(rule))).toEqual({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Save",
                targets: [{ cartLine: { id: "line-standard" } }],
                value: { fixedAmount: { amount: "1.00", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    });
  });
  it("emits one clean subtotal award", () => {
    expect(lines(fixture({ ...tier, discountClass: "order" }))).toEqual({
      operations: [
        {
          orderDiscountsAdd: {
            selectionStrategy: "FIRST",
            candidates: [
              {
                message: "Save",
                targets: [{ orderSubtotal: { excludedCartLineIds: [] } }],
                value: { fixedAmount: { amount: "3.00" } },
              },
            ],
          },
        },
      ],
    });
  });
  it("discounts an existing gift only on the line target", () => {
    const input = fixture({
      type: "free_gwp",
      key: "gift",
      message: "Gift",
      currencyCode,
      giftVariantId: "wrap",
      thresholdCents: 1000,
    });
    expect(lines(input)).toMatchObject({
      operations: [
        {
          productDiscountsAdd: {
            candidates: [
              {
                targets: [{ cartLine: { id: "line-wrap" } }],
                value: { fixedAmount: { amount: "10.00" } },
              },
            ],
          },
        },
      ],
    });
    expect(delivery(input)).toEqual({ operations: [] });
  });
  it("uses only eligible spend and targets every delivery group", () => {
    expect(delivery(fixture(shipping, "9.99"))).toEqual({ operations: [] });
    expect(lines(fixture(shipping))).toEqual({ operations: [] });
    expect(delivery(fixture(shipping))).toEqual({
      operations: [
        {
          deliveryDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Free shipping",
                targets: [{ deliveryGroup: { id: "A" } }, { deliveryGroup: { id: "B" } }],
                value: { percentage: { value: "100.0" } },
              },
            ],
          },
        },
      ],
    });
  });
  it("fails closed on missing filters, invalid config, unsafe prices or a kernel error", () => {
    const empty = { operations: [] };
    const input = fixture(shipping);
    for (const metafield of [
      null,
      { jsonValue: {} },
      { jsonValue: { ...compile([shipping], "shopify_function"), digest: "0".repeat(64) } },
    ]) {
      const bad = { ...input, discount: { metafield } };
      expect(delivery(bad)).toEqual(empty);
      expect(lines(bad)).toEqual(empty);
    }
    expect(
      delivery(input, () => {
        throw new Error("trap");
      }),
    ).toEqual(empty);
    input.cart.lines[2]!.merchandise.product.hasTags = [];
    expect(delivery(input)).toEqual(empty);
    expect(lines(fixture(tier, "10.001"))).toEqual(empty);
  });
});
