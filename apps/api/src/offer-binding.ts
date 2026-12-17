import { AttributeBindingSchema, scanForSecretsOrPii } from "@archwayai/convert-config";
import type {
  AttributeBinding,
  CartLine,
  LineAttribute,
  RankedCandidate,
  Ruleset,
} from "@archwayai/convert-rules-engine";
import type { UpsellOffer } from "./contract.ts";

interface BindingSource {
  readonly attributeBinding?: AttributeBinding | undefined;
  readonly customAttributes?: readonly LineAttribute[] | undefined;
}

const attributes = (values: Map<string, string>) =>
  Array.from(values, ([key, value]) => ({ key, value }));

/** A trigger can be explicit, the variant being upgraded, or the product selected by a rule. */
function sourceLines(
  lines: readonly CartLine[],
  candidate: RankedCandidate | undefined,
  ruleset: Ruleset | undefined,
  triggerLineId: string | undefined,
) {
  if (candidate?.upgradeFromVariantId !== undefined)
    return lines.filter(
      (line) =>
        line.variantId === candidate.upgradeFromVariantId &&
        (triggerLineId === undefined || line.lineId === triggerLineId),
    );
  const selected =
    triggerLineId === undefined ? lines : lines.filter((line) => line.lineId === triggerLineId);
  const rule = ruleset?.rules.find((r) => r.id === candidate?.sourceRuleId);
  const predicates: ((line: CartLine) => boolean)[] = [];
  for (const condition of rule?.conditions ?? []) {
    if (!("operator" in condition) || condition.operator === "none") continue;
    switch (condition.type) {
      case "cart_contains_product":
        predicates.push((line) => condition.productIds.includes(line.productId));
        break;
      case "cart_contains_variant":
        predicates.push((line) => condition.variantIds.includes(line.variantId));
        break;
      case "cart_contains_sku":
        predicates.push((line) => line.sku !== undefined && condition.skus.includes(line.sku));
        break;
      case "cart_contains_collection":
        predicates.push(
          (line) => line.collectionIds?.some((id) => condition.collectionIds.includes(id)) === true,
        );
        break;
      case "cart_contains_tag":
        predicates.push((line) => line.tags?.some((tag) => condition.tags.includes(tag)) === true);
        break;
    }
  }
  if (predicates.length)
    return selected.filter((line) =>
      rule?.match === "all"
        ? predicates.every((matches) => matches(line))
        : predicates.some((matches) => matches(line)),
    );
  return triggerLineId === undefined ? undefined : selected;
}

/** Rule attributes override block defaults. Only explicitly named values from one line may fill gaps. */
export function resolveOfferBinding(
  lines: readonly CartLine[],
  candidate?: RankedCandidate,
  defaults?: BindingSource,
  ruleset?: Ruleset,
  triggerLineId?: string,
): Pick<UpsellOffer, "customAttributes" | "attributeBinding" | "configuratorFlowKey"> | null {
  const policy = candidate?.attributeBinding ?? defaults?.attributeBinding;
  const fixed = new Map<string, string>();
  for (const attr of [
    ...(defaults?.customAttributes ?? []),
    ...(candidate?.customAttributes ?? []),
  ])
    fixed.set(attr.key, attr.value);
  if (policy === undefined) return { customAttributes: attributes(fixed) };
  const binding = AttributeBindingSchema.parse(policy);
  const {
    requiredKeys = [],
    optionalKeys = [],
    sourceStrategy,
    configuratorFlowKey,
    missingPolicy,
  } = binding;
  const metadata = {
    attributeBinding: binding,
    ...(configuratorFlowKey && { configuratorFlowKey }),
  };
  if (binding.mode !== "inherit_from_cart")
    return { ...metadata, customAttributes: attributes(fixed) };
  const triggers = sourceLines(lines, candidate, ruleset, triggerLineId);
  const sources =
    sourceStrategy === "primary_line"
      ? lines.slice(0, 1)
      : sourceStrategy === "any_matching_line"
        ? lines
        : (triggers ?? (sourceStrategy === "trigger_line" && lines.length !== 1 ? [] : lines));
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const complete = (values: Map<string, string>) =>
    requiredKeys.every((key) => values.get(key)?.trim());
  for (const line of sources) {
    const values = new Map(fixed);
    for (const { key, value } of line.attributes ?? []) {
      if (
        allowed.has(key) &&
        !values.has(key) &&
        value.trim() &&
        !/[<>\p{Cc}]/u.test(value) &&
        !scanForSecretsOrPii(value).length
      )
        values.set(key, value);
    }
    if (values.size > fixed.size && complete(values))
      return { ...metadata, customAttributes: attributes(values) };
  }
  if (
    complete(fixed) ||
    (missingPolicy === "fallback_static" && fixed.size > 0) ||
    ((missingPolicy === "configure" || missingPolicy === "launch_configurator") &&
      configuratorFlowKey)
  )
    return { ...metadata, customAttributes: attributes(fixed) };
  return null;
}
