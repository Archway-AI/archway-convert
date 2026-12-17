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
  it("uses only eligible spend, honors post-discount totalAmount on combining delivery discounts, and gates discountClasses", () => {
    expect(delivery(fixture(shipping, "9.99"))).toEqual({ operations: [] });
    expect(lines(fixture(shipping))).toEqual({ operations: [] });
    const combining = fixture(shipping, "10.00");
    // Simulate a prior product discount lowering cart.cost.subtotalAmount below sum(amountPerQuantity)
    // and reducing line-wrap to $0.00 post-discount while standard stays $10.00.
    combining.cart.cost.subtotalAmount.amount = "20.00";
    combining.cart.lines[0]!.cost.totalAmount = { amount: "10.00", currencyCode };
    combining.cart.lines[1]!.cost.totalAmount = { amount: "0.00", currencyCode };
    combining.cart.lines[2]!.cost.totalAmount = { amount: "10.00", currencyCode };
    combining.discount.discountClasses = ["SHIPPING"];
    expect(delivery(combining)).toEqual({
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
    // Discount node registered without SHIPPING class must never emit deliveryDiscountsAdd.
    combining.discount.discountClasses = ["PRODUCT"];
    expect(delivery(combining)).toEqual({ operations: [] });
    // Filtered order tier emits productDiscountsAdd, so an ORDER-only registration gates it out.
    const gated = fixture({ ...tier, ...filters, discountClass: "order" });
    gated.discount.discountClasses = ["ORDER"];
    expect(lines(gated)).toEqual({ operations: [] });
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

  it("includes quantity_break requiredTag and requiredCollectionId in query configuration and evaluates matching lines", () => {
    const qbRule: DiscountRule = {
      type: "quantity_break",
      key: "qb-vip",
      message: "Buy 2 save 20%",
      currencyCode,
      requiredTag: "bulk",
      requiredCollectionId: "gid://shopify/Collection/7",
      scope: "per_variant",
      tiers: [{ minQuantity: 2, percentOff: 20 }],
    };
    const manifest = compile([qbRule], "shopify_function");
    const config = discountConfiguration(manifest);
    expect(config.tags).toEqual(["bulk"]);
    expect(config.collectionIds).toEqual(["gid://shopify/Collection/7"]);
    const out = lines({
      discount: { metafield: { jsonValue: config } },
      cart: {
        cost: { subtotalAmount: { amount: "40.00", currencyCode } },
        lines: [
          {
            id: "line-bulk",
            quantity: 2,
            cost: { amountPerQuantity: { amount: "20.00", currencyCode } },
            merchandise: {
              __typename: "ProductVariant",
              id: "v-bulk",
              product: {
                id: "p-bulk",
                hasTags: [{ tag: "bulk", hasTag: true }],
                inCollections: [{ collectionId: "gid://shopify/Collection/7", isMember: true }],
              },
            },
          },
        ],
      },
    });
    expect(out).toEqual({
      operations: [
        {
          productDiscountsAdd: {
            selectionStrategy: "ALL",
            candidates: [
              {
                message: "Buy 2 save 20%",
                targets: [{ cartLine: { id: "line-bulk" } }],
                value: { fixedAmount: { amount: "8.00", appliesToEachItem: false } },
              },
            ],
          },
        },
      ],
    });
  });
});
