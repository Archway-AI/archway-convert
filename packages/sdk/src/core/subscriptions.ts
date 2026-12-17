import { applyBasisPoints, percentSaved } from "./money.js";
import type { CartLine, CartLineUpdateInput } from "./cart.js";

type SubscriptionLine = Pick<
  CartLine,
  "variantId" | "unitPriceCents" | "sellingPlanId" | "oneTimePriceCents"
>;

export type SellingPlan = {
  readonly sellingPlanId: string;
  readonly name?: string | undefined;
  readonly variantIds?: readonly string[] | undefined;
} & (
  | {
      readonly recurringPriceCents: number;
      readonly discountCents?: undefined;
      readonly discountPercent?: undefined;
    }
  | {
      readonly discountPercent: number;
      readonly recurringPriceCents?: undefined;
      readonly discountCents?: undefined;
    }
  | {
      readonly discountCents: number;
      readonly recurringPriceCents?: undefined;
      readonly discountPercent?: undefined;
    }
);

function nonnegativeCents(cents: number) {
  if (!Number.isSafeInteger(cents) || cents < 0)
    throw new RangeError("Expected nonnegative integer cents");
  return cents;
}

function recurringPrice(plan: SellingPlan, base: number) {
  if (plan.recurringPriceCents !== undefined) return nonnegativeCents(plan.recurringPriceCents);
  if (plan.discountCents !== undefined)
    return Math.max(0, base - nonnegativeCents(plan.discountCents));
  const percent = plan.discountPercent;
  if (!Number.isFinite(percent) || percent < 0 || percent > 100)
    throw new RangeError("Expected a discount from 0 to 100");
  const basisPoints = Math.round(percent * 100);
  return applyBasisPoints(base, 10000 - basisPoints);
}

export function resolveSubscriptionOption(
  cartLine: SubscriptionLine,
  sellingPlans: readonly SellingPlan[],
) {
  const activeSellingPlanId = cartLine.sellingPlanId?.trim() ? cartLine.sellingPlanId : null;
  const base = nonnegativeCents(cartLine.oneTimePriceCents ?? cartLine.unitPriceCents);
  const options = sellingPlans
    .filter((plan) => !plan.variantIds || plan.variantIds.includes(cartLine.variantId))
    .map((plan) => {
      if (!plan.sellingPlanId.trim()) throw new RangeError("Expected a nonempty sellingPlanId");
      const recurringPriceCents = recurringPrice(plan, base);
      const savingsCents = Math.max(0, base - recurringPriceCents);
      return {
        sellingPlanId: plan.sellingPlanId,
        name: plan.name,
        recurringPriceCents,
        savingsCents,
        savingsPercent: percentSaved(savingsCents, base),
      };
    });
  return { isSubscribed: activeSellingPlanId !== null, activeSellingPlanId, options };
}

export function buildSubscriptionSwitchMutation(
  cartLine: Pick<CartLine, "lineId">,
  targetSellingPlanId: string | null,
): CartLineUpdateInput {
  if (!cartLine.lineId.trim()) throw new RangeError("Expected a nonempty lineId");
  if (targetSellingPlanId !== null && !targetSellingPlanId.trim())
    throw new RangeError("Expected a nonempty sellingPlanId");
  return { id: cartLine.lineId, sellingPlanId: targetSellingPlanId };
}

export type SubscriptionResolution = ReturnType<typeof resolveSubscriptionOption>;
export type SubscriptionOption = SubscriptionResolution["options"][number];
