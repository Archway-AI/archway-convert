import { RulesetSchema } from "@archwayai/convert-config/schema";
import type {
  Condition,
  Rule,
  RuleAction,
  Ruleset,
  SetOperator,
} from "@archwayai/convert-rules-engine/types";
import { formatAmount } from "../../money";
import type { Json } from "../config/promo-builder";

export const rulesetEditHref = (id: string) => "/rulesets?edit=" + encodeURIComponent(id);

/** The first candidate that is a complete ruleset, with every setting it leaves out filled in. */
export function readRuleset(...candidates: readonly (Json | undefined)[]): Ruleset | null {
  for (const candidate of candidates) {
    const parsed = RulesetSchema.safeParse(candidate);
    if (parsed.success) return parsed.data as Ruleset;
  }
  return null;
}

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

/** `currency` is what the amounts are in. Null shows them in minor units instead of guessing. */
export function describeCondition(
  condition: Condition,
  currency: string | null = "USD",
  showIds = true,
): string {
  const selected = (noun: string, ids: readonly string[], operator: SetOperator) => {
    if (showIds) return contains(cartIncludes, operator, noun, ids);
    const verb = operator === "none" ? "cart does not include" : "cart includes";
    if (ids.length === 1) return verb + " the selected " + noun;
    return (
      verb +
      (operator === "all" ? " all " : " any of the ") +
      ids.length +
      " selected " +
      noun +
      "s"
    );
  };
  const money = (cents: number) => formatAmount(cents, currency);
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
      return selected("product", condition.productIds, condition.operator);
    case "cart_contains_variant":
      return selected("variant", condition.variantIds, condition.operator);
    case "cart_contains_collection":
      return selected("collection", condition.collectionIds, condition.operator);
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
        ? showIds
          ? condition.variantIds.join(", ")
          : "the selected variants"
        : "cart variants";
      const scope = condition.scope === "all_matching" ? "all" : "any";
      return `${range("inventory", condition.min, condition.max)} for ${scope} of ${target}`;
    }
    case "line_attribute":
      return `line attribute ${condition.key} ${operand(condition.operator, condition.value, condition.values)}`;
    case "group": {
      const inner = condition.conditions
        .map((child) => describeCondition(child, currency, showIds))
        // A "not" group matches only when none of its conditions do.
        .join(condition.match === "all" ? " and " : " or ");
      return condition.match === "not" ? `not (${inner})` : `(${inner})`;
    }
  }
}

/** Every setting of an action by name, so two versions that differ never read the same. */
const settingLabels: Readonly<Record<string, string>> = {
  excludeInCart: "leave out items in the cart",
  includeUnavailable: "include unavailable items",
  discountPercent: "percent off",
  badge: "badge",
  sortBy: "sorted by",
  limit: "maximum products",
  source: "based on",
  minConfidence: "minimum confidence",
  minSupport: "minimum support",
  minPriceCents: "minimum price",
  maxPriceCents: "maximum price",
  referenceType: "refers to",
  copyOverride: "copy",
  attributeBinding: "line attribute rules",
  customAttributes: "custom line attributes",
  ctaLabel: "button label",
  requiredKeys: "required",
  optionalKeys: "optional",
  sourceStrategy: "taken from",
  configuratorFlowKey: "configurator",
  presetKey: "preset",
  missingPolicy: "when missing",
  fromVariantId: "from variant",
  fromProductTag: "from tag",
  toVariantId: "to variant",
  priceDeltaCents: "price difference",
};

/** Fixed choices whose saved names are not words a merchant would use. */
const choiceLabels: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  mode: {
    static: "static",
    inherit_from_cart: "inherit from cart",
    requires_configuration: "requires configuration",
  },
  sourceStrategy: {
    trigger_line: "trigger line",
    primary_line: "primary line",
    any_matching_line: "any matching line",
  },
};

function settingValue(name: string, value: unknown, currency: string | null): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number")
    return name.endsWith("Cents") ? formatAmount(value, currency) : String(value);
  if (Array.isArray(value))
    return value.map((item) => settingValue(name, item, currency)).join(", ");
  if (typeof value === "object" && value !== null) return `(${settings(value, currency)})`;
  const choice = choiceLabels[name]?.[String(value)];
  if (choice) return choice;
  // Only fixed choices such as price_asc are single words with underscores in lowercase.
  return name === "sortBy" || name === "source" || name === "missingPolicy"
    ? String(value).replaceAll("_", " ")
    : String(value);
}
const settings = (named: object, currency: string | null): string =>
  Object.entries(named)
    .filter(([, setting]) => setting !== undefined)
    .map(
      ([name, setting]) =>
        `${settingLabels[name] ?? name} ${settingValue(name, setting, currency)}`,
    )
    .join(", ");

/** "recommend linen-towel (badge New)" and so on. */
export function describeAction(action: RuleAction, currency: string | null = "USD"): string {
  const withSettings = (offer: string, { type: _type, ...rest }: { readonly type: string }) => {
    const extra = settings(rest, currency);
    return extra ? `${offer} (${extra})` : offer;
  };
  switch (action.type) {
    case "static_variants": {
      const { variantIds, ...rest } = action;
      return withSettings(`recommend ${variantIds.join(", ")}`, rest);
    }
    case "collection_filter": {
      const { collectionId, ...rest } = action;
      return withSettings(`recommend products from collection ${collectionId}`, rest);
    }
    case "metafield_references": {
      const { namespace, key, ...rest } = action;
      return withSettings(`recommend products listed in metafield ${namespace}.${key}`, rest);
    }
    case "variant_upgrade": {
      const { upgrades, ...rest } = action;
      return withSettings(
        `offer upgrades ${upgrades.map((upgrade) => settingValue("upgrades", upgrade, currency)).join(", ")}`,
        rest,
      );
    }
    case "copurchase":
      return withSettings("recommend products often bought together", action);
    case "no_products":
      return withSettings("recommend no products", action);
  }
}

/** One rule in full: when it applies, what it recommends and how it runs. */
export function describeRule(rule: Rule, currency: string | null = "USD"): string {
  const when = rule.conditions
    .map((condition) => describeCondition(condition, currency))
    .join(rule.match === "all" ? " and " : " or ");
  return [
    `${rule.name ? `${rule.name} (${rule.id})` : rule.id}: ${when ? `when ${when}, ` : "always "}${describeAction(rule.action, currency)}`,
    `priority ${rule.priority ?? 0}`,
    ...(rule.stopOnMatch ? ["stops after a match"] : []),
  ].join(", ");
}

export function offerSummary(set: Ruleset) {
  const actions = set.rules.map((rule) => rule.action);
  if (actions.every((action) => action.type === "no_products")) return "Shows no offer";
  const count =
    set.maxResults ??
    (actions.length === 1 && actions[0]?.type === "static_variants"
      ? actions[0].variantIds.length
      : undefined);
  return count ? `Suggests ${count} product${count === 1 ? "" : "s"}` : "Suggests products";
}
