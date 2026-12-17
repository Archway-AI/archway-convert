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
    case "date_window":
      return [
        condition.afterIso && `after ${condition.afterIso}`,
        condition.beforeIso && `before ${condition.beforeIso}`,
      ]
        .filter(Boolean)
        .join(" and ");
    case "cart_attribute":
      return `cart attribute ${condition.key} ${operand(condition.operator, condition.value, condition.values)}`;
    case "discount_code":
      return `discount code ${operand(condition.operator, undefined, condition.codes)}`;
    case "customer_total_spent":
      return range("customer spend", condition.minCents, condition.maxCents, money);
    case "scoped_cart_quantity":
    case "scoped_cart_subtotal": {
      const scope = [
        condition.requiredTag && `tag ${condition.requiredTag}`,
        condition.requiredCollectionId && `collection ${condition.requiredCollectionId}`,
      ]
        .filter(Boolean)
        .join(" and ");
      const bounds =
        condition.type === "scoped_cart_quantity"
          ? range("quantity", condition.min, condition.max)
          : range("subtotal", condition.minCents, condition.maxCents, money);
      return scope ? `${bounds} for ${scope}` : bounds;
    }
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
    case "product_metafield":
      return `${(condition.scope ?? "any_line").replace("_", " ")} with metafield ${condition.namespace}.${condition.key} ${operand(condition.operator, condition.value, condition.values)}`;
    case "inventory_level": {
      const target = condition.variantIds?.length
        ? condition.variantIds.join(", ")
        : "cart variants";
      const scope = condition.scope === "all_matching" ? "all" : "any";
      return `${range("inventory", condition.min, condition.max)} for ${scope} of ${target}`;
    }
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
