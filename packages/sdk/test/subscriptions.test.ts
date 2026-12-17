import { expect, it } from "vitest";
import {
  resolveSubscriptionOption,
  buildSubscriptionSwitchMutation,
  type SellingPlan,
} from "../src/core/subscriptions.js";

const line = { lineId: "line", variantId: "v", unitPriceCents: 999 };
const plans: readonly SellingPlan[] = [
  { sellingPlanId: "a", discountPercent: 12.5, variantIds: ["v"] },
  { sellingPlanId: "b", discountCents: 150 },
  { sellingPlanId: "c", recurringPriceCents: 799 },
  { sellingPlanId: "d", discountPercent: 10, variantIds: ["other"] },
];

it("computes eligible per-unit prices with one round to integer cents", () => {
  expect(resolveSubscriptionOption(line, plans)).toMatchObject({
    isSubscribed: false,
    activeSellingPlanId: null,
    options: [
      { sellingPlanId: "a", recurringPriceCents: 874, savingsCents: 125, savingsPercent: 12.51 },
      { sellingPlanId: "b", recurringPriceCents: 849, savingsCents: 150, savingsPercent: 15.02 },
      { sellingPlanId: "c", recurringPriceCents: 799, savingsCents: 200, savingsPercent: 20.02 },
    ],
  });
});

it("uses the one-time price even when the line is already discounted", () => {
  const subscribed = { ...line, unitPriceCents: 799, oneTimePriceCents: 999, sellingPlanId: "c" };
  const result = resolveSubscriptionOption(subscribed, plans);
  expect(result.isSubscribed).toBe(true);
  expect(result.activeSellingPlanId).toBe("c");
  expect(result.options[2]?.savingsCents).toBe(200);
});

it("caps a fixed reduction and avoids division by zero or negative savings", () => {
  const { options } = resolveSubscriptionOption({ ...line, unitPriceCents: 0 }, plans);
  expect(options[1]).toMatchObject({ recurringPriceCents: 0, savingsCents: 0, savingsPercent: 0 });
  expect(options[2]).toMatchObject({
    recurringPriceCents: 799,
    savingsCents: 0,
    savingsPercent: 0,
  });
});

it("builds Storefront updates for both directions without changing quantity", () => {
  expect(buildSubscriptionSwitchMutation(line, "a")).toEqual({ id: "line", sellingPlanId: "a" });
  expect(buildSubscriptionSwitchMutation(line, null)).toEqual({ id: "line", sellingPlanId: null });
});

it("rejects a non-integer recurring price", () => {
  expect(() =>
    resolveSubscriptionOption(line, [{ sellingPlanId: "bad", recurringPriceCents: 50.5 }]),
  ).toThrow(RangeError);
});

it("ignores undefined price fields and treats blank active plans as one-time", () => {
  expect(
    resolveSubscriptionOption({ ...line, sellingPlanId: "  " }, [
      {
        sellingPlanId: "a",
        recurringPriceCents: undefined,
        discountCents: undefined,
        discountPercent: 10,
      },
      { sellingPlanId: "b", recurringPriceCents: undefined, discountCents: 0 },
    ]),
  ).toMatchObject({
    activeSellingPlanId: null,
    isSubscribed: false,
    options: [{ recurringPriceCents: 899 }, { recurringPriceCents: 999 }],
  });
});

it("rejects blank plan and line IDs", () => {
  expect(() => buildSubscriptionSwitchMutation(line, " ")).toThrow(RangeError);
  expect(() => buildSubscriptionSwitchMutation({ lineId: "" }, null)).toThrow(RangeError);
  expect(() => resolveSubscriptionOption(line, [{ sellingPlanId: " ", discountCents: 5 }])).toThrow(
    RangeError,
  );
});
