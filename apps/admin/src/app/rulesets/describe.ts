import type { Condition } from "@archwayai/convert-rules-engine/types";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);

function range(
  label: string,
  min: number | undefined,
  max: number | undefined,
  unit: (value: number) => string = String,
) {
  if (min !== undefined && max !== undefined) return `${label} ${unit(min)} to ${unit(max)}`;
  if (min !== undefined) return `${label} ≥ ${unit(min)}`;
  if (max !== undefined) return `${label} ≤ ${unit(max)}`;
  return `any ${label}`;
}

const values = (value?: string, list?: readonly string[]) => list?.join(", ") ?? value ?? "";
const operand = (operator: string, value?: string, list?: readonly string[]) =>
  operator === "exists" || operator === "not_exists"
    ? operator.replace("_", " ")
    : `${operator.replace("_", " ")} ${values(value, list)}`;

export function describeCondition(condition: Condition): string {
  switch (condition.type) {
    case "cart_subtotal":
      return range("subtotal", condition.minCents, condition.maxCents, money);
    case "cart_line_count":
      return range("cart lines", condition.min, condition.max);
    case "customer_order_count":
      return range("customer orders", condition.min, condition.max);
    case "country_code":
      return `country is ${condition.operator === "not_in" ? "not " : ""}${condition.countries.join(" or ")}`;
    case "currency_code":
      return `currency is ${condition.operator === "not_in" ? "not " : ""}${condition.currencies.join(" or ")}`;
    case "cart_contains_product":
      return `cart has ${condition.operator} of product ${condition.productIds.join(", ")}`;
    case "cart_contains_variant":
      return `cart has ${condition.operator} of variant ${condition.variantIds.join(", ")}`;
    case "cart_contains_collection":
      return `cart has ${condition.operator} of collection ${condition.collectionIds.join(", ")}`;
    case "cart_contains_tag":
      return `cart has ${condition.operator} of tag ${condition.tags.join(", ")}`;
    case "cart_contains_sku":
      return `cart has ${condition.operator} of SKU ${condition.skus.join(", ")}`;
    case "customer_tag":
      return `customer has ${condition.operator} of tag ${condition.tags.join(", ")}`;
    case "customer_subscriber":
      return `customer is ${condition.isSubscriber ? "" : "not "}a subscriber`;
    case "utm_param":
      return `${condition.param} ${operand(condition.operator, condition.value, condition.values)}`;
    case "line_attribute":
      return `line attribute ${condition.key} ${operand(condition.operator, condition.value, condition.values)}`;
    case "group": {
      const inner = condition.conditions
        .map(describeCondition)
        .join(condition.match === "any" ? " or " : " and ");
      return condition.match === "not" ? `not (${inner})` : `(${inner})`;
    }
  }
}
