import {
  AttributeBindingSchema,
  MAX_LINE_ATTRIBUTES,
  scanForSecretsOrPii,
} from "@archwayai/convert-config";
import type {
  AttributeBinding,
  CartLine,
  Condition,
  LineAttribute,
  RankedCandidate,
  Ruleset,
} from "@archwayai/convert-rules-engine";
import type { UpsellOffer } from "./contract.ts";

interface BindingSource {
  readonly attributeBinding?: AttributeBinding | undefined;
  readonly customAttributes?: readonly LineAttribute[] | undefined;
}

const UNSAFE_TEXT_RE = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;
const DIGIT_RUN_RE = /\+?\(?\d[\d\s().-]*\d/g;
const MIN_PII_DIGITS = 7;

function hasPhoneOrCardNumber(text: string): boolean {
  for (const run of text.match(DIGIT_RUN_RE) ?? []) {
    if (run.replace(/\D/g, "").length >= MIN_PII_DIGITS) return true;
  }
  return false;
}

function isSafeBoundKey(key: string): boolean {
  return (
    key.trim() !== "" &&
    !key.startsWith("_") &&
    !UNSAFE_TEXT_RE.test(key) &&
    scanForSecretsOrPii(key).length === 0
  );
}

function isSafeBoundValue(value: string): boolean {
  return (
    value.trim() !== "" &&
    !UNSAFE_TEXT_RE.test(value) &&
    scanForSecretsOrPii(value).length === 0 &&
    !hasPhoneOrCardNumber(value)
  );
}

const attributes = (values: Map<string, string>) =>
  Array.from(values, ([key, value]) => ({ key, value }));

function collectLinePredicates(
  conditions: readonly Condition[],
  out: ((line: CartLine) => boolean)[],
): void {
  for (const condition of conditions) {
    if (condition.type === "group") {
      if (condition.match !== "not") collectLinePredicates(condition.conditions, out);
      continue;
    }
    if (!("operator" in condition) || condition.operator === "none") continue;
    switch (condition.type) {
      case "cart_contains_product":
        out.push((line) => condition.productIds.includes(line.productId));
        break;
      case "cart_contains_variant":
        out.push((line) => condition.variantIds.includes(line.variantId));
        break;
      case "cart_contains_sku":
        out.push((line) => line.sku !== undefined && condition.skus.includes(line.sku));
        break;
      case "cart_contains_collection":
        out.push(
          (line) => line.collectionIds?.some((id) => condition.collectionIds.includes(id)) === true,
        );
        break;
      case "cart_contains_tag":
        out.push((line) => line.tags?.some((tag) => condition.tags.includes(tag)) === true);
        break;
    }
  }
}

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
  if (rule) collectLinePredicates(rule.conditions, predicates);
  if (predicates.length) {
    if (rule?.match === "all") {
      const exact = selected.filter((line) => predicates.every((matches) => matches(line)));
      // Cart-level AND conditions (e.g. product P1 + product P2) may be satisfied across distinct lines.
      return exact.length > 0
        ? exact
        : selected.filter((line) => predicates.some((matches) => matches(line)));
    }
    return selected.filter((line) => predicates.some((matches) => matches(line)));
  }
  return triggerLineId === undefined ? undefined : selected;
}

type Binding = Pick<UpsellOffer, "customAttributes" | "attributeBinding" | "configuratorFlowKey">;

/**
 * Rule attributes override block defaults. Only explicitly named values from one line may fill gaps. An offer whose
 * merged attributes exceed `MAX_LINE_ATTRIBUTES` is dropped, since the checkout extension would refuse it anyway.
 */
export function resolveOfferBinding(
  lines: readonly CartLine[],
  candidate?: RankedCandidate,
  defaults?: BindingSource,
  ruleset?: Ruleset,
  triggerLineId?: string,
): Binding | null {
  const binding = bindOffer(lines, candidate, defaults, ruleset, triggerLineId);
  return binding && binding.customAttributes.length <= MAX_LINE_ATTRIBUTES ? binding : null;
}

function bindOffer(
  lines: readonly CartLine[],
  candidate?: RankedCandidate,
  defaults?: BindingSource,
  ruleset?: Ruleset,
  triggerLineId?: string,
): Binding | null {
  const policy = candidate?.attributeBinding ?? defaults?.attributeBinding;
  const fixed = new Map<string, string>();
  for (const attr of [
    ...(defaults?.customAttributes ?? []),
    ...(candidate?.customAttributes ?? []),
  ]) {
    fixed.set(attr.key, attr.value);
  }
  if (policy === undefined) return { customAttributes: attributes(fixed) };

  const parsed = AttributeBindingSchema.safeParse(policy);
  if (!parsed.success) return null;
  const binding = parsed.data;

  // Sanitize static attributes on bound offers so private/control/PII values never bypass checks.
  const safeFixed = new Map<string, string>();
  for (const [key, value] of fixed) {
    if (isSafeBoundKey(key) && isSafeBoundValue(value)) {
      safeFixed.set(key, value);
    }
  }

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
  if (binding.mode === "static") {
    return { ...metadata, customAttributes: attributes(safeFixed) };
  }
  if (binding.mode === "requires_configuration") {
    if (!configuratorFlowKey) return null;
    return { ...metadata, customAttributes: attributes(safeFixed) };
  }

  // inherit_from_cart: fail closed if requiredKeys is empty or contains unsafe keys.
  if (requiredKeys.length === 0 || requiredKeys.some((key) => !isSafeBoundKey(key))) {
    return null;
  }

  const triggers = sourceLines(lines, candidate, ruleset, triggerLineId);
  const sources =
    sourceStrategy === "primary_line"
      ? lines.slice(0, 1)
      : sourceStrategy === "any_matching_line"
        ? (triggers ?? lines)
        : (triggers ?? (sourceStrategy === "trigger_line" && lines.length !== 1 ? [] : lines));
  const allowed = new Set([...requiredKeys, ...optionalKeys].filter(isSafeBoundKey));
  const complete = (values: Map<string, string>) =>
    requiredKeys.every((key) => {
      const value = values.get(key);
      return value !== undefined && isSafeBoundValue(value);
    });

  for (const line of sources) {
    // Last-write-wins per cart line so trailing blank/unsafe values clear earlier values.
    const lineAttrs = new Map<string, string>();
    for (const { key, value } of line.attributes ?? []) {
      lineAttrs.set(key, value);
    }
    const values = new Map(safeFixed);
    for (const [key, value] of lineAttrs) {
      if (allowed.has(key) && !values.has(key) && isSafeBoundValue(value)) {
        values.set(key, value);
      }
    }
    if (values.size > safeFixed.size && complete(values)) {
      return { ...metadata, customAttributes: attributes(values) };
    }
  }

  if (
    complete(safeFixed) ||
    ((missingPolicy === "configure" || missingPolicy === "launch_configurator") &&
      configuratorFlowKey)
  ) {
    return { ...metadata, customAttributes: attributes(safeFixed) };
  }
  return null;
}

export type BindingDropReason =
  | "invalid_binding_policy"
  | "missing_configurator_flow"
  | "missing_required_keys"
  | "too_many_attributes"
  | "unsafe_attribute_key_or_value";

/**
 * Why `resolveOfferBinding` returned `null` for these same arguments. Call it only after a `null`. The attribute cap
 * is judged on the merged list, inherited cart values included, exactly as `resolveOfferBinding` judged it.
 */
export function bindingDropReason(
  lines: readonly CartLine[],
  candidate: RankedCandidate,
  defaults?: BindingSource,
  ruleset?: Ruleset,
  triggerLineId?: string,
): BindingDropReason {
  const merged = bindOffer(lines, candidate, defaults, ruleset, triggerLineId);
  if (merged && merged.customAttributes.length > MAX_LINE_ATTRIBUTES) return "too_many_attributes";
  const keys = new Set(
    [...(defaults?.customAttributes ?? []), ...(candidate.customAttributes ?? [])].map(
      (attr) => attr.key,
    ),
  );
  if (keys.size > MAX_LINE_ATTRIBUTES) return "too_many_attributes";
  const parsed = AttributeBindingSchema.safeParse(
    candidate.attributeBinding ?? defaults?.attributeBinding,
  );
  if (!parsed.success) return "invalid_binding_policy";
  if (parsed.data.mode === "requires_configuration") return "missing_configurator_flow";
  const requiredKeys = parsed.data.requiredKeys ?? [];
  if (requiredKeys.length === 0) return "invalid_binding_policy";
  if (requiredKeys.some((key) => !isSafeBoundKey(key))) return "unsafe_attribute_key_or_value";
  return "missing_required_keys";
}
