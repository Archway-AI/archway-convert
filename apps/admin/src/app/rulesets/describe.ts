import type { Condition, SetOperator } from "@archwayai/convert-rules-engine/types";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);

function range(
  label: string,
  min: number | undefined,
  max: number | undefined,
  unit: (value: number) => string = String,
) {
  if (min !== undefined && max !== undefined) return `${label} is ${unit(min)} to ${unit(max)}`;
  if (min !== undefined) return `${label} is at least ${unit(min)}`;
  if (max !== undefined) return `${label} is at most ${unit(max)}`;
  return `any ${label}`;
}

/** "at least 1 line", "at most 3 orders" or "2 to 4 lines". */
function amount(noun: string, min: number | undefined, max: number | undefined) {
  const counted = (value: number) => `${value} ${value === 1 ? noun : noun + "s"}`;
  if (min !== undefined && max !== undefined) return `${min} to ${counted(max)}`;
  if (min !== undefined) return `at least ${counted(min)}`;
  if (max !== undefined) return `at most ${counted(max)}`;
  return `any number of ${noun}s`;
}

/** "a", "a or b", "a, b or c". */
const listed = (items: readonly string[], word: "and" | "or") =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} ${word} ${items.at(-1)}` : items.join();

/** "cart includes products a or b", "cart does not have tag gift" and so on. */
function contains(
  [has, lacks]: readonly [has: string, lacks: string],
  operator: SetOperator,
  noun: string,
  items: readonly string[],
) {
  const many = items.length > 1;
  const nouns = many ? noun + "s" : noun;
  if (operator === "none") return `${lacks} ${nouns} ${listed(items, "or")}`;
  if (operator === "all" && many) return `${has} all ${nouns} ${listed(items, "and")}`;
  return `${has} ${nouns} ${listed(items, "or")}`;
}
const cartIncludes = ["cart includes", "cart does not include"] as const;
const cartHas = ["cart has", "cart does not have"] as const;
const customerHas = ["customer has", "customer does not have"] as const;

const operators: Readonly<Record<string, string>> = {
  not_exists: "does not exist",
  not_equals: "does not equal",
  in: "is one of",
  not_in: "is not one of",
};
const values = (value?: string, list?: readonly string[]) => list?.join(", ") ?? value ?? "";
const operand = (operator: string, value?: string, list?: readonly string[]) =>
  operator === "exists" || operator === "not_exists"
    ? (operators[operator] ?? operator)
    : `${operators[operator] ?? operator} ${values(value, list)}`;

export function describeCondition(condition: Condition): string {
  switch (condition.type) {
    case "date_window":
      return `date is ${[
        condition.afterIso && `after ${condition.afterIso}`,
        condition.beforeIso && `before ${condition.beforeIso}`,
      ]
        .filter(Boolean)
        .join(" and ")}`;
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
      return `cart has ${amount(condition.mode === "total_quantity" ? "item" : "line", condition.min, condition.max)}`;
    case "customer_order_count":
      return `customer has ${amount("order", condition.min, condition.max)}`;
    case "country_code":
      return `country is ${condition.operator === "not_in" ? "not " : ""}${condition.countries.join(" or ")}`;
    case "currency_code":
      return `currency is ${condition.operator === "not_in" ? "not " : ""}${condition.currencies.join(" or ")}`;
    case "cart_contains_product":
      return contains(cartIncludes, condition.operator, "product", condition.productIds);
    case "cart_contains_variant":
      return contains(cartIncludes, condition.operator, "variant", condition.variantIds);
    case "cart_contains_collection":
      return contains(cartIncludes, condition.operator, "collection", condition.collectionIds);
    case "cart_contains_tag":
      return contains(cartHas, condition.operator, "tag", condition.tags);
    case "cart_contains_sku":
      return contains(cartIncludes, condition.operator, "SKU", condition.skus);
    case "customer_tag":
      return contains(customerHas, condition.operator, "tag", condition.tags);
    case "customer_subscriber":
      return `customer is ${condition.isSubscriber ? "" : "not "}a subscriber`;
    case "utm_param":
      return `${condition.param} ${operand(condition.operator, condition.value, condition.values)}`;
    case "product_metafield":
      return `${(condition.scope ?? "any_line").replaceAll("_", " ")} with metafield ${condition.namespace}.${condition.key} ${operand(condition.operator, condition.value, condition.values)}`;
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
