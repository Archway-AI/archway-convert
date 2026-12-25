import type {
  AttributeBinding,
  CartLine,
  CatalogCandidate,
  Condition,
  CopyOverride,
  EvaluationContext,
  EvaluationResult,
  RankedCandidate,
  Rule,
  RuleAction,
  Ruleset,
  SetOperator,
  StringOperator,
} from "./types.ts";

export const MAX_AST_DEPTH = 6;
export const DEFAULT_MAX_RESULTS = 12;

const MAX_COPY_SCALARS = 200;
const UNSAFE_COPY_CHAR = /[<>\p{Cc}\p{Cf}\u2028\u2029]/u;
const LINE_SCOPES = new Set<string>(["any_line", "all_lines", "no_line"]);
const INVENTORY_SCOPES = new Set<string>(["any_matching", "all_matching"]);

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Most rules one ruleset may hold. */
export const MAX_RULES = 256;
/** Most condition nodes, groups included, across every rule of one ruleset. */
export const MAX_AST_NODES = 2048;

const RULE_MATCHES: ReadonlySet<string> = new Set(["all", "any"]);
const GROUP_MATCHES: ReadonlySet<string> = new Set(["all", "any", "not"]);
const SET_OPERATORS: ReadonlySet<string> = new Set(["any", "all", "none"]);
const STRING_OPERATORS: ReadonlySet<string> = new Set([
  "exists",
  "not_exists",
  "equals",
  "not_equals",
  "contains",
  "in",
]);
const IN_OPERATORS: ReadonlySet<string> = new Set(["in", "not_in"]);
const DISCOUNT_CODE_OPERATORS: ReadonlySet<string> = new Set([
  "in",
  "not_in",
  "exists",
  "not_exists",
]);

/** The operators each condition type accepts; types without an operator are absent. */
const CONDITION_OPERATORS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["cart_contains_product", SET_OPERATORS],
  ["cart_contains_variant", SET_OPERATORS],
  ["cart_contains_collection", SET_OPERATORS],
  ["cart_contains_tag", SET_OPERATORS],
  ["cart_contains_sku", SET_OPERATORS],
  ["customer_tag", SET_OPERATORS],
  ["cart_attribute", STRING_OPERATORS],
  ["line_attribute", STRING_OPERATORS],
  ["product_metafield", STRING_OPERATORS],
  ["utm_param", STRING_OPERATORS],
  ["discount_code", DISCOUNT_CODE_OPERATORS],
  ["country_code", IN_OPERATORS],
  ["currency_code", IN_OPERATORS],
]);

function cloneAttributeBinding(binding: AttributeBinding): AttributeBinding {
  return {
    mode: binding.mode,
    ...(binding.requiredKeys !== undefined ? { requiredKeys: [...binding.requiredKeys] } : {}),
    ...(binding.optionalKeys !== undefined ? { optionalKeys: [...binding.optionalKeys] } : {}),
    ...(binding.sourceStrategy !== undefined ? { sourceStrategy: binding.sourceStrategy } : {}),
    ...(binding.configuratorFlowKey !== undefined
      ? { configuratorFlowKey: binding.configuratorFlowKey }
      : {}),
    ...(binding.presetKey !== undefined ? { presetKey: binding.presetKey } : {}),
    ...(binding.missingPolicy !== undefined ? { missingPolicy: binding.missingPolicy } : {}),
  };
}

function validateStringCondition(
  operator: StringOperator,
  value: string | undefined,
  values: readonly string[] | undefined,
  condPath: string,
  errors: string[],
): void {
  if (
    (operator === "equals" || operator === "not_equals" || operator === "contains") &&
    value === undefined
  ) {
    errors.push(`${condPath}: operator "${operator}" requires "value"`);
  }
  if (operator === "in" && (values === undefined || values.length === 0)) {
    errors.push(`${condPath}: operator "in" requires a non-empty "values" array`);
  }
}

function validateMetafield(
  field: { readonly namespace: string; readonly key: string },
  path: string,
  errors: string[],
): void {
  if (!field.namespace.trim()) errors.push(`${path}: namespace must be non-empty`);
  if (!field.key.trim()) errors.push(`${path}: key must be non-empty`);
}

function validateAction(action: RuleAction, path: string, errors: string[]): void {
  switch (action.type) {
    case "static_variants":
      if (action.variantIds.length === 0) {
        errors.push(`${path}: static_variants requires at least one variantId`);
      }
      break;
    case "collection_filter":
    case "copurchase":
    case "metafield_references":
      if (action.type === "metafield_references") validateMetafield(action, path, errors);
      if (action.type === "collection_filter") {
        if (action.minPriceCents !== undefined && !isNonNegSafeInt(action.minPriceCents)) {
          errors.push(`${path}: minPriceCents must be a non-negative safe integer`);
        }
        if (action.maxPriceCents !== undefined && !isNonNegSafeInt(action.maxPriceCents)) {
          errors.push(`${path}: maxPriceCents must be a non-negative safe integer`);
        }
        if (
          action.minPriceCents !== undefined &&
          action.maxPriceCents !== undefined &&
          action.minPriceCents > action.maxPriceCents
        ) {
          errors.push(`${path}: minPriceCents cannot exceed maxPriceCents`);
        }
      }
      if (action.limit !== undefined && (!Number.isInteger(action.limit) || action.limit < 1)) {
        errors.push(`${path}: limit must be a positive integer`);
      }
      break;
    case "variant_upgrade":
      if (action.upgrades.length === 0) {
        errors.push(`${path}: variant_upgrade requires at least one upgrade mapping`);
      }
      for (let i = 0; i < action.upgrades.length; i++) {
        const u = action.upgrades[i]!;
        if (u.fromVariantId === undefined && u.fromProductTag === undefined) {
          errors.push(
            `${path}.upgrades[${i}]: must specify at least one of fromVariantId or fromProductTag`,
          );
        }
      }
      break;
  }
}

function validateConditions(
  conditions: readonly Condition[],
  depth: number,
  path: string,
  errors: string[],
  budget: { nodes: number },
): void {
  if (depth > MAX_AST_DEPTH) {
    errors.push(`${path}: condition nesting exceeds max AST depth (${MAX_AST_DEPTH})`);
    return;
  }
  if (!Array.isArray(conditions)) {
    errors.push(`${path}: conditions must be an array`);
    return;
  }

  for (let i = 0; i < conditions.length; i++) {
    const cond = conditions[i]!;
    const condPath = `${path}[${i}]`;
    budget.nodes += 1;
    if (budget.nodes > MAX_AST_NODES) {
      errors.push(`${condPath}: ruleset exceeds max AST node count (${MAX_AST_NODES})`);
      return;
    }
    const operators = CONDITION_OPERATORS.get(cond.type);
    if (operators && !operators.has((cond as { operator?: unknown }).operator as string)) {
      errors.push(
        `${condPath}: invalid operator "${String((cond as { operator?: unknown }).operator)}"`,
      );
    }
    switch (cond.type) {
      case "customer_total_spent":
      case "scoped_cart_subtotal":
        if (cond.minCents !== undefined && !isNonNegSafeInt(cond.minCents)) {
          errors.push(`${condPath}: minCents must be a non-negative safe integer`);
        }
        if (cond.maxCents !== undefined && !isNonNegSafeInt(cond.maxCents)) {
          errors.push(`${condPath}: maxCents must be a non-negative safe integer`);
        }
        if (cond.minCents === undefined && cond.maxCents === undefined) {
          errors.push(`${condPath}: ${cond.type} requires minCents and/or maxCents`);
        }
        if (
          cond.minCents !== undefined &&
          cond.maxCents !== undefined &&
          cond.minCents > cond.maxCents
        ) {
          errors.push(
            `${condPath}: minCents (${cond.minCents}) cannot exceed maxCents (${cond.maxCents})`,
          );
        }
        break;
      case "cart_subtotal":
        if (cond.minCents !== undefined && !isNonNegSafeInt(cond.minCents)) {
          errors.push(`${condPath}: minCents must be a non-negative safe integer`);
        }
        if (cond.maxCents !== undefined && !isNonNegSafeInt(cond.maxCents)) {
          errors.push(`${condPath}: maxCents must be a non-negative safe integer`);
        }
        if (cond.minCents === undefined && cond.maxCents === undefined) {
          errors.push(`${condPath}: ${cond.type} requires minCents and/or maxCents`);
        }
        if (
          cond.minCents !== undefined &&
          cond.maxCents !== undefined &&
          cond.minCents > cond.maxCents
        ) {
          errors.push(
            `${condPath}: minCents (${cond.minCents}) cannot exceed maxCents (${cond.maxCents})`,
          );
        }
        break;
      case "inventory_level":
      case "scoped_cart_quantity":
        if (cond.min !== undefined && !isNonNegSafeInt(cond.min)) {
          errors.push(`${condPath}: min must be a non-negative safe integer`);
        }
        if (cond.max !== undefined && !isNonNegSafeInt(cond.max)) {
          errors.push(`${condPath}: max must be a non-negative safe integer`);
        }
        if (cond.min === undefined && cond.max === undefined) {
          errors.push(
            cond.type === "inventory_level"
              ? `${condPath}: inventory_level requires min or max`
              : `${condPath}: scoped_cart_quantity requires min and/or max`,
          );
        }
        if (cond.min !== undefined && cond.max !== undefined && cond.min > cond.max) {
          errors.push(
            cond.type === "inventory_level"
              ? `${condPath}: min cannot exceed max`
              : `${condPath}: min (${cond.min}) cannot exceed max (${cond.max})`,
          );
        }
        if (cond.type === "inventory_level" && cond.variantIds?.length === 0) {
          errors.push(`${condPath}: variantIds must be non-empty`);
        }
        if (
          cond.type === "inventory_level" &&
          cond.scope !== undefined &&
          !INVENTORY_SCOPES.has(cond.scope)
        ) {
          errors.push(`${condPath}: invalid scope "${String(cond.scope)}"`);
        }
        break;
      case "cart_line_count":
      case "customer_order_count":
        if (cond.min !== undefined && !isNonNegSafeInt(cond.min)) {
          errors.push(`${condPath}: min must be a non-negative safe integer`);
        }
        if (cond.max !== undefined && !isNonNegSafeInt(cond.max)) {
          errors.push(`${condPath}: max must be a non-negative safe integer`);
        }
        if (cond.min === undefined && cond.max === undefined) {
          errors.push(`${condPath}: ${cond.type} requires min and/or max`);
        }
        if (cond.min !== undefined && cond.max !== undefined && cond.min > cond.max) {
          errors.push(`${condPath}: min (${cond.min}) cannot exceed max (${cond.max})`);
        }
        break;
      case "discount_code":
        if ((cond.operator === "in" || cond.operator === "not_in") && !cond.codes?.length) {
          errors.push(
            `${condPath}: operator "${cond.operator}" requires a non-empty "codes" array`,
          );
        }
        break;
      case "cart_attribute":
      case "line_attribute":
      case "utm_param":
      case "product_metafield":
        if (cond.type === "product_metafield") validateMetafield(cond, condPath, errors);
        if (
          (cond.type === "product_metafield" || cond.type === "line_attribute") &&
          cond.scope !== undefined &&
          !LINE_SCOPES.has(cond.scope)
        ) {
          errors.push(`${condPath}: invalid scope "${String(cond.scope)}"`);
        }
        validateStringCondition(cond.operator, cond.value, cond.values, condPath, errors);
        break;
      case "date_window": {
        const after = instant(cond.afterIso);
        const before = instant(cond.beforeIso);
        if (cond.afterIso !== undefined && after === undefined) {
          errors.push(`${condPath}: afterIso must be an ISO date or zoned timestamp`);
        }
        if (cond.beforeIso !== undefined && before === undefined) {
          errors.push(`${condPath}: beforeIso must be an ISO date or zoned timestamp`);
        }
        break;
      }
      case "group":
        if (!GROUP_MATCHES.has(cond.match)) {
          errors.push(`${condPath}: invalid match "${String(cond.match)}"`);
        }
        if (Array.isArray(cond.conditions) && cond.conditions.length === 0) {
          errors.push(`${condPath}: group conditions must be non-empty`);
        }
        validateConditions(cond.conditions, depth + 1, `${condPath}.conditions`, errors, budget);
        break;
      default:
        break;
    }
  }
}

export function validateRulesetAst(ruleset: Ruleset): readonly string[] {
  const errors: string[] = [];
  if (!ruleset.id.trim()) {
    errors.push("ruleset.id must be non-empty");
  }
  if (
    ruleset.maxResults !== undefined &&
    (!Number.isInteger(ruleset.maxResults) || ruleset.maxResults < 1)
  ) {
    errors.push("ruleset.maxResults must be a positive integer");
  }
  if (ruleset.rules.length > MAX_RULES) {
    errors.push(`ruleset exceeds max rule count (${MAX_RULES})`);
    return errors;
  }
  const seenRuleIds = new Set<string>();
  const budget = { nodes: 0 };
  for (let i = 0; i < ruleset.rules.length; i++) {
    const rule = ruleset.rules[i]!;
    if (!RULE_MATCHES.has(rule.match)) {
      errors.push(`rules[${i}].match must be "all" or "any"`);
    }
    if (!rule.id.trim()) {
      errors.push(`rules[${i}].id must be non-empty`);
    } else if (seenRuleIds.has(rule.id)) {
      errors.push(`duplicate rule id "${rule.id}"`);
    } else {
      seenRuleIds.add(rule.id);
    }
    validateConditions(rule.conditions, 1, `rules[${i}].conditions`, errors, budget);
    validateAction(rule.action, `rules[${i}].action`, errors);
  }
  if (ruleset.fallbackAction) {
    validateAction(ruleset.fallbackAction, "fallbackAction", errors);
  }
  return errors;
}

function matchSetOperator(
  haystack: ReadonlySet<string>,
  needles: readonly string[],
  operator: SetOperator,
): boolean {
  if (needles.length === 0) {
    return operator === "none";
  }
  switch (operator) {
    case "any":
      return needles.some((needle) => haystack.has(needle));
    case "all":
      return needles.every((needle) => haystack.has(needle));
    case "none":
      return needles.every((needle) => !haystack.has(needle));
  }
}

function matchStringOperator(
  actual: string | undefined,
  operator: StringOperator,
  value?: string,
  values?: readonly string[],
): boolean {
  switch (operator) {
    case "exists":
      return actual !== undefined && actual.length > 0;
    case "not_exists":
      return actual === undefined || actual.length === 0;
    case "equals":
      return actual !== undefined && value !== undefined && actual === value;
    case "not_equals":
      return value !== undefined && actual !== value;
    case "contains":
      return actual !== undefined && value !== undefined && actual.includes(value);
    case "in":
      return actual !== undefined && values !== undefined && values.includes(actual);
  }
}

interface LineFieldSummary {
  presentCount: number;
  nonEmptyCount: number;
  readonly values: Set<string>;
}

interface CompiledConditionMeta {
  readonly afterInstant?: bigint | undefined;
  readonly beforeInstant?: bigint | undefined;
  readonly countriesUpper?: ReadonlySet<string> | undefined;
  readonly currenciesUpper?: ReadonlySet<string> | undefined;
  readonly codesLower?: readonly string[] | undefined;
  readonly valuesSet?: ReadonlySet<string> | undefined;
  readonly metafieldKey?: string | undefined;
}

const compiledConditionCache = new WeakMap<Condition, CompiledConditionMeta>();

function compileConditionTree(conditions: readonly Condition[]): void {
  for (const cond of conditions) {
    switch (cond.type) {
      case "date_window":
        compiledConditionCache.set(cond, {
          afterInstant: instant(cond.afterIso),
          beforeInstant: instant(cond.beforeIso),
        });
        break;
      case "country_code":
        compiledConditionCache.set(cond, {
          countriesUpper: new Set(cond.countries.map((c) => c.toUpperCase())),
        });
        break;
      case "currency_code":
        compiledConditionCache.set(cond, {
          currenciesUpper: new Set(cond.currencies.map((c) => c.toUpperCase())),
        });
        break;
      case "discount_code":
        if (cond.codes !== undefined) {
          compiledConditionCache.set(cond, {
            codesLower: cond.codes.map(asciiLower),
          });
        }
        break;
      case "product_metafield":
        compiledConditionCache.set(cond, {
          metafieldKey: `${cond.namespace}\0${cond.key}`,
          ...(cond.values !== undefined ? { valuesSet: new Set(cond.values) } : {}),
        });
        break;
      case "line_attribute":
      case "cart_attribute":
      case "utm_param":
        if (cond.values !== undefined) {
          compiledConditionCache.set(cond, { valuesSet: new Set(cond.values) });
        }
        break;
      case "group":
        compileConditionTree(cond.conditions);
        break;
      default:
        break;
    }
  }
}

export interface IndexedContext {
  readonly raw: EvaluationContext;
  readonly productIds: ReadonlySet<string>;
  readonly variantIds: ReadonlySet<string>;
  readonly collectionIds: ReadonlySet<string>;
  readonly lineTags: ReadonlySet<string>;
  readonly skus: ReadonlySet<string>;
  readonly customerTags: ReadonlySet<string>;
  readonly distinctLineCount: number;
  readonly totalQuantity: number;
  readonly upperCountryCode: string | undefined;
  readonly upperCurrencyCode: string;
  readonly copyTokenCache: Map<string, string | null>;
  // Lazy O(1) lookup indexes built once per evaluation only when a condition/action needs them.
  _nowInstantParsed?: boolean;
  _nowInstant?: bigint | undefined;
  _cartAttributesMap?: Map<string, string>;
  _appliedDiscountsLower?: Set<string>;
  _inventoryByVariantId?: Map<string, number | null | undefined>;
  _lineAttrIndex?: Map<string, LineFieldSummary>;
  _lineMetafieldIndex?: Map<string, LineFieldSummary>;
  _catalogByVariantId?: Map<string, CatalogCandidate>;
  _catalogByProductId?: Map<string, CatalogCandidate[]>;
  _catalogByCollectionId?: Map<string, CatalogCandidate[]>;
}

function getNowInstant(idx: IndexedContext): bigint | undefined {
  if (!idx._nowInstantParsed) {
    idx._nowInstantParsed = true;
    idx._nowInstant = instant(idx.raw.nowIso);
  }
  return idx._nowInstant;
}

function getCartAttributesMap(idx: IndexedContext): Map<string, string> {
  if (idx._cartAttributesMap === undefined) {
    const map = new Map<string, string>();
    for (const attr of idx.raw.cartAttributes ?? []) {
      if (!map.has(attr.key)) map.set(attr.key, attr.value);
    }
    idx._cartAttributesMap = map;
  }
  return idx._cartAttributesMap;
}

function getAppliedDiscountsLower(idx: IndexedContext): Set<string> {
  if (idx._appliedDiscountsLower === undefined) {
    const set = new Set<string>();
    for (const code of idx.raw.appliedDiscountCodes ?? []) {
      set.add(asciiLower(code));
    }
    idx._appliedDiscountsLower = set;
  }
  return idx._appliedDiscountsLower;
}

function getInventoryByVariantId(idx: IndexedContext): Map<string, number | null | undefined> {
  if (idx._inventoryByVariantId === undefined) {
    const map = new Map<string, number | null | undefined>();
    // Catalog entry takes precedence over cart line even when catalog entry's inventoryQuantity is null/undefined.
    for (const item of idx.raw.catalog ?? []) {
      if (!map.has(item.variantId)) map.set(item.variantId, item.inventoryQuantity);
    }
    for (const line of idx.raw.cart.lines) {
      if (!map.has(line.variantId)) map.set(line.variantId, line.inventoryQuantity);
    }
    idx._inventoryByVariantId = map;
  }
  return idx._inventoryByVariantId;
}

function getCatalogByVariantId(idx: IndexedContext): Map<string, CatalogCandidate> {
  if (idx._catalogByVariantId === undefined) {
    const map = new Map<string, CatalogCandidate>();
    for (const item of idx.raw.catalog ?? []) {
      if (!map.has(item.variantId)) map.set(item.variantId, item);
    }
    idx._catalogByVariantId = map;
  }
  return idx._catalogByVariantId;
}

function getCatalogByProductId(idx: IndexedContext): Map<string, CatalogCandidate[]> {
  if (idx._catalogByProductId === undefined) {
    const map = new Map<string, CatalogCandidate[]>();
    for (const item of idx.raw.catalog ?? []) {
      let bucket = map.get(item.productId);
      if (bucket === undefined) {
        bucket = [];
        map.set(item.productId, bucket);
      }
      bucket.push(item);
    }
    idx._catalogByProductId = map;
  }
  return idx._catalogByProductId;
}

function getCatalogByCollectionId(idx: IndexedContext): Map<string, CatalogCandidate[]> {
  if (idx._catalogByCollectionId === undefined) {
    const map = new Map<string, CatalogCandidate[]>();
    for (const item of idx.raw.catalog ?? []) {
      const cols = item.collectionIds;
      const seen = cols.length > 1 ? new Set<string>() : undefined;
      for (const colId of cols) {
        if (seen !== undefined) {
          if (seen.has(colId)) continue;
          seen.add(colId);
        }
        let bucket = map.get(colId);
        if (bucket === undefined) {
          bucket = [];
          map.set(colId, bucket);
        }
        bucket.push(item);
      }
    }
    idx._catalogByCollectionId = map;
  }
  return idx._catalogByCollectionId;
}

const EMPTY_LINE_FIELD_MAP = new Map<string, LineFieldSummary>();

function getLineAttrIndex(idx: IndexedContext): Map<string, LineFieldSummary> {
  if (idx._lineAttrIndex === undefined) {
    let map: Map<string, LineFieldSummary> | undefined;
    for (const line of idx.raw.cart.lines) {
      const attrs = line.attributes;
      if (!attrs || attrs.length === 0) continue;
      map ??= new Map<string, LineFieldSummary>();
      // Preserve first-match semantics per line matching Array.prototype.find.
      const seenOnLine = attrs.length > 1 ? new Set<string>() : undefined;
      for (const attr of attrs) {
        if (seenOnLine !== undefined) {
          if (seenOnLine.has(attr.key)) continue;
          seenOnLine.add(attr.key);
        }
        let summary = map.get(attr.key);
        if (summary === undefined) {
          summary = { presentCount: 0, nonEmptyCount: 0, values: new Set<string>() };
          map.set(attr.key, summary);
        }
        summary.presentCount += 1;
        if (attr.value.length > 0) summary.nonEmptyCount += 1;
        summary.values.add(attr.value);
      }
    }
    idx._lineAttrIndex = map ?? EMPTY_LINE_FIELD_MAP;
  }
  return idx._lineAttrIndex;
}

function getLineMetafieldIndex(idx: IndexedContext): Map<string, LineFieldSummary> {
  if (idx._lineMetafieldIndex === undefined) {
    let map: Map<string, LineFieldSummary> | undefined;
    for (const line of idx.raw.cart.lines) {
      const fields = line.metafields;
      if (!fields || fields.length === 0) continue;
      map ??= new Map<string, LineFieldSummary>();
      const seenOnLine = fields.length > 1 ? new Set<string>() : undefined;
      for (const field of fields) {
        const k = `${field.namespace}\0${field.key}`;
        if (seenOnLine !== undefined) {
          if (seenOnLine.has(k)) continue;
          seenOnLine.add(k);
        }
        let summary = map.get(k);
        if (summary === undefined) {
          summary = { presentCount: 0, nonEmptyCount: 0, values: new Set<string>() };
          map.set(k, summary);
        }
        summary.presentCount += 1;
        if (field.value.length > 0) summary.nonEmptyCount += 1;
        summary.values.add(field.value);
      }
    }
    idx._lineMetafieldIndex = map ?? EMPTY_LINE_FIELD_MAP;
  }
  return idx._lineMetafieldIndex;
}

function matchLineFieldIndexed(
  summary: LineFieldSummary | undefined,
  lineCount: number,
  scope: "any_line" | "all_lines" | "no_line",
  operator: StringOperator,
  value: string | undefined,
  values: readonly string[] | undefined,
  valuesSet: ReadonlySet<string> | undefined,
): boolean {
  const present = summary?.presentCount ?? 0;
  const nonEmpty = summary?.nonEmptyCount ?? 0;
  let anyMatch: boolean;
  let allMatch: boolean;
  switch (operator) {
    case "exists":
      anyMatch = nonEmpty > 0;
      allMatch = lineCount > 0 && nonEmpty === lineCount;
      break;
    case "not_exists":
      anyMatch = nonEmpty < lineCount;
      allMatch = lineCount > 0 && nonEmpty === 0;
      break;
    case "equals":
      if (value === undefined) {
        anyMatch = false;
        allMatch = false;
      } else {
        const hasVal = summary !== undefined && summary.values.has(value);
        anyMatch = hasVal;
        allMatch = lineCount > 0 && present === lineCount && summary!.values.size === 1 && hasVal;
      }
      break;
    case "not_equals":
      if (value === undefined) {
        anyMatch = false;
        allMatch = false;
      } else {
        const hasVal = summary !== undefined && summary.values.has(value);
        anyMatch =
          lineCount > 0 &&
          (present < lineCount || !hasVal || (summary !== undefined && summary.values.size > 1));
        allMatch = lineCount > 0 && !hasVal;
      }
      break;
    case "contains":
      if (value === undefined || summary === undefined) {
        anyMatch = false;
        allMatch = false;
      } else {
        let found = false;
        let allContained = present === lineCount && lineCount > 0;
        for (const v of summary.values) {
          if (v.includes(value)) found = true;
          else allContained = false;
          if (found && !allContained) break;
        }
        anyMatch = found;
        allMatch = allContained;
      }
      break;
    case "in":
      if (values === undefined || values.length === 0 || summary === undefined) {
        anyMatch = false;
        allMatch = false;
      } else {
        let found = false;
        let allIn = present === lineCount && lineCount > 0;
        if (valuesSet !== undefined && summary.values.size <= values.length) {
          for (const v of summary.values) {
            if (valuesSet.has(v)) found = true;
            else allIn = false;
            if (found && !allIn) break;
          }
        } else {
          for (const v of values) {
            if (summary.values.has(v)) {
              found = true;
              break;
            }
          }
          if (allIn) {
            if (!found) {
              allIn = false;
            } else {
              const set = valuesSet ?? new Set(values);
              for (const v of summary.values) {
                if (!set.has(v)) {
                  allIn = false;
                  break;
                }
              }
            }
          }
        }
        anyMatch = found;
        allMatch = allIn;
      }
      break;
  }
  switch (scope) {
    case "any_line":
      return anyMatch;
    case "all_lines":
      return allMatch;
    case "no_line":
      return !anyMatch;
    default:
      return false;
  }
}

export function validateInventory(
  items: readonly (CartLine | CatalogCandidate)[],
  path: string,
): void {
  for (const [i, item] of items.entries()) {
    if (
      item.inventoryQuantity !== undefined &&
      item.inventoryQuantity !== null &&
      !isNonNegSafeInt(item.inventoryQuantity)
    ) {
      throw new Error(`${path}[${i}]: inventoryQuantity must be a non-negative safe integer`);
    }
  }
}

export function buildIndexedContext(context: EvaluationContext): IndexedContext {
  const productIds = new Set<string>();
  const variantIds = new Set<string>();
  const collectionIds = new Set<string>();
  const lineTags = new Set<string>();
  const skus = new Set<string>();
  let totalQuantity = 0;

  for (const line of context.cart.lines) {
    if (!isNonNegSafeInt(line.quantity) || !isNonNegSafeInt(line.unitPriceCents)) {
      throw new Error("Invalid cart line numeric field");
    }
    productIds.add(line.productId);
    variantIds.add(line.variantId);
    totalQuantity += line.quantity;
    if (!isNonNegSafeInt(totalQuantity)) throw new Error("Invalid cart total quantity");
    if (line.sku !== undefined && line.sku.length > 0) {
      skus.add(line.sku);
    }
    if (line.collectionIds) {
      for (const col of line.collectionIds) {
        collectionIds.add(col);
      }
    }
    if (line.tags) {
      for (const tag of line.tags) {
        lineTags.add(tag);
      }
    }
  }

  if (!isNonNegSafeInt(context.cart.subtotalCents)) {
    throw new Error("Invalid cart.subtotalCents");
  }
  if (context.customer?.orderCount !== undefined && !isNonNegSafeInt(context.customer.orderCount)) {
    throw new Error("Invalid customer.orderCount");
  }
  if (
    context.customer?.totalSpentCents !== undefined &&
    !isNonNegSafeInt(context.customer.totalSpentCents)
  ) {
    throw new Error("Invalid customer.totalSpentCents");
  }
  for (const item of context.catalog ?? []) {
    if (!isNonNegSafeInt(item.priceCents)) {
      throw new Error("Invalid catalog item priceCents");
    }
  }
  const customerTags = new Set<string>(context.customer?.tags ?? []);

  return {
    raw: context,
    productIds,
    variantIds,
    collectionIds,
    lineTags,
    skus,
    customerTags,
    distinctLineCount: context.cart.lines.length,
    totalQuantity,
    upperCountryCode: context.countryCode?.toUpperCase(),
    upperCurrencyCode: context.cart.currencyCode.toUpperCase(),
    copyTokenCache: new Map<string, string | null>(),
  };
}

// Restrict parsing to calendar dates or zoned ISO timestamps. Reject normalized
// invalid dates and retain sub-millisecond precision when comparing bounds.
export function instant(value: string | undefined): bigint | undefined {
  if (value === undefined) return undefined;
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
      value,
    );
  if (!match) return undefined;
  const [, date, time, fraction, zone] = match;
  const midnight = Date.parse(date!);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date)
    return undefined;
  const millis = time ? Date.parse(`${date}T${time}${zone}`) : midnight;
  if (!Number.isFinite(millis)) return undefined;
  return BigInt(millis) * 1_000_000n + BigInt((fraction ?? "").padEnd(9, "0"));
}

function asciiLower(value: string): string {
  // Fast ASCII lowercase without RegExp callback allocations.
  let out = "";
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      out += value.slice(start, i) + String.fromCharCode(code + 32);
      start = i + 1;
    }
  }
  return start === 0 ? value : out + value.slice(start);
}

/**
 * Kleene three-valued truth: `undefined` means the context cannot decide the condition (an unknown
 * countryCode). Groups propagate it so a `not` group never turns an unknown into a match; rule
 * boundaries resolve it to `false` (fail closed).
 */
export type Truth = boolean | undefined;

/** Kleene AND/OR/NOR over children, short-circuiting only on a known deciding value. */
export function combineTruth(
  match: "all" | "any" | "not",
  conditions: readonly Condition[],
  evaluate: (cond: Condition) => Truth,
): Truth {
  const decisive = match !== "all";
  let unknown = false;
  for (const cond of conditions) {
    const truth = evaluate(cond);
    if (truth === decisive) return match === "any";
    if (truth === undefined) unknown = true;
  }
  return unknown ? undefined : match !== "any";
}

export function evaluateCondition(cond: Condition, idx: IndexedContext, depth: number): Truth {
  if (depth > MAX_AST_DEPTH) {
    throw new Error(`Condition AST exceeded max depth (${MAX_AST_DEPTH})`);
  }

  switch (cond.type) {
    case "cart_contains_product":
      return matchSetOperator(idx.productIds, cond.productIds, cond.operator);
    case "cart_contains_variant":
      return matchSetOperator(idx.variantIds, cond.variantIds, cond.operator);
    case "cart_contains_collection":
      return matchSetOperator(idx.collectionIds, cond.collectionIds, cond.operator);
    case "cart_contains_tag":
      return matchSetOperator(idx.lineTags, cond.tags, cond.operator);
    case "cart_contains_sku":
      return matchSetOperator(idx.skus, cond.skus, cond.operator);
    case "date_window": {
      const now = getNowInstant(idx);
      if (now === undefined) return false;
      const meta = compiledConditionCache.get(cond);
      const after = meta !== undefined ? meta.afterInstant : instant(cond.afterIso);
      const before = meta !== undefined ? meta.beforeInstant : instant(cond.beforeIso);
      return (
        (cond.afterIso === undefined || (after !== undefined && now > after)) &&
        (cond.beforeIso === undefined || (before !== undefined && now < before))
      );
    }
    case "cart_attribute": {
      const meta = compiledConditionCache.get(cond);
      const actual = getCartAttributesMap(idx).get(cond.key);
      if (cond.operator === "in" && meta?.valuesSet !== undefined) {
        return actual !== undefined && meta.valuesSet.has(actual);
      }
      return matchStringOperator(actual, cond.operator, cond.value, cond.values);
    }
    case "discount_code": {
      const applied = idx.raw.appliedDiscountCodes;
      if (cond.operator === "exists") return applied !== undefined && applied.length > 0;
      if (cond.operator === "not_exists") return applied === undefined || applied.length === 0;
      let found = false;
      if (
        applied !== undefined &&
        applied.length > 0 &&
        cond.codes !== undefined &&
        cond.codes.length > 0
      ) {
        const appliedLower = getAppliedDiscountsLower(idx);
        const meta = compiledConditionCache.get(cond);
        if (meta?.codesLower !== undefined) {
          for (const candidate of meta.codesLower) {
            if (appliedLower.has(candidate)) {
              found = true;
              break;
            }
          }
        } else {
          for (const candidate of cond.codes) {
            if (appliedLower.has(asciiLower(candidate))) {
              found = true;
              break;
            }
          }
        }
      }
      if (cond.operator === "in") return found;
      if (cond.operator === "not_in") return !found;
      return false;
    }
    case "scoped_cart_quantity":
    case "scoped_cart_subtotal": {
      let total = 0n;
      for (const line of idx.raw.cart.lines) {
        if (cond.requiredTag !== undefined && !line.tags?.includes(cond.requiredTag)) continue;
        if (
          cond.requiredCollectionId !== undefined &&
          !line.collectionIds?.includes(cond.requiredCollectionId)
        )
          continue;
        const quantity = BigInt(line.quantity);
        total +=
          cond.type === "scoped_cart_quantity" ? quantity : quantity * BigInt(line.unitPriceCents);
      }
      const min = cond.type === "scoped_cart_quantity" ? cond.min : cond.minCents;
      const max = cond.type === "scoped_cart_quantity" ? cond.max : cond.maxCents;
      return (min === undefined || total >= min) && (max === undefined || total <= max);
    }
    case "customer_total_spent": {
      const spent = idx.raw.customer?.totalSpentCents;
      return (
        spent !== undefined &&
        (cond.minCents === undefined || spent >= cond.minCents) &&
        (cond.maxCents === undefined || spent <= cond.maxCents)
      );
    }
    case "cart_subtotal": {
      const subtotal = idx.raw.cart.subtotalCents;
      if (cond.minCents !== undefined && subtotal < cond.minCents) return false;
      if (cond.maxCents !== undefined && subtotal > cond.maxCents) return false;
      return true;
    }
    case "cart_line_count": {
      const count = cond.mode === "total_quantity" ? idx.totalQuantity : idx.distinctLineCount;
      if (cond.min !== undefined && count < cond.min) return false;
      if (cond.max !== undefined && count > cond.max) return false;
      return true;
    }
    case "inventory_level": {
      const lines = idx.raw.cart.lines;
      const min = cond.min;
      const max = cond.max;
      const matchesQty = (qty: number | null | undefined): boolean =>
        qty !== undefined &&
        qty !== null &&
        (min === undefined || qty >= min) &&
        (max === undefined || qty <= max);
      const all = cond.scope === "all_matching";
      if (cond.variantIds) {
        const invMap = getInventoryByVariantId(idx);
        if (all) {
          for (const id of cond.variantIds) {
            if (!matchesQty(invMap.get(id))) return false;
          }
          return true;
        }
        for (const id of cond.variantIds) {
          if (matchesQty(invMap.get(id))) return true;
        }
        return false;
      }
      if (all) {
        if (lines.length === 0) return false;
        for (const line of lines) {
          if (!matchesQty(line.inventoryQuantity)) return false;
        }
        return true;
      }
      for (const line of lines) {
        if (matchesQty(line.inventoryQuantity)) return true;
      }
      return false;
    }
    case "product_metafield": {
      const scope = cond.scope ?? "any_line";
      const meta = compiledConditionCache.get(cond);
      const key = meta?.metafieldKey ?? `${cond.namespace}\0${cond.key}`;
      return matchLineFieldIndexed(
        getLineMetafieldIndex(idx).get(key),
        idx.raw.cart.lines.length,
        scope,
        cond.operator,
        cond.value,
        cond.values,
        meta?.valuesSet,
      );
    }
    case "line_attribute": {
      const scope = cond.scope ?? "any_line";
      const attrMap = getLineAttrIndex(idx);
      const summary = attrMap.size === 0 ? undefined : attrMap.get(cond.key);
      const valuesSet =
        cond.operator === "in" ? compiledConditionCache.get(cond)?.valuesSet : undefined;
      return matchLineFieldIndexed(
        summary,
        idx.raw.cart.lines.length,
        scope,
        cond.operator,
        cond.value,
        cond.values,
        valuesSet,
      );
    }
    case "customer_tag":
      return matchSetOperator(idx.customerTags, cond.tags, cond.operator);
    case "customer_subscriber":
      return Boolean(idx.raw.customer?.isSubscriber) === cond.isSubscriber;
    case "customer_order_count": {
      const count = idx.raw.customer?.orderCount ?? 0;
      if (cond.min !== undefined && count < cond.min) return false;
      if (cond.max !== undefined && count > cond.max) return false;
      return true;
    }
    case "country_code": {
      const upper = idx.upperCountryCode;
      if (!upper) return undefined;
      const list = cond.countries;
      let allowed = false;
      if (list.length <= 4) {
        for (let i = 0; i < list.length; i++) {
          const c = list[i]!;
          if (c === upper || c.toUpperCase() === upper) {
            allowed = true;
            break;
          }
        }
      } else {
        const meta = compiledConditionCache.get(cond);
        allowed =
          meta?.countriesUpper !== undefined
            ? meta.countriesUpper.has(upper)
            : list.some((c) => c.toUpperCase() === upper);
      }
      return cond.operator === "in" ? allowed : !allowed;
    }
    case "currency_code": {
      const upper = idx.upperCurrencyCode;
      const list = cond.currencies;
      let allowed = false;
      if (list.length <= 4) {
        for (let i = 0; i < list.length; i++) {
          const c = list[i]!;
          if (c === upper || c.toUpperCase() === upper) {
            allowed = true;
            break;
          }
        }
      } else {
        const meta = compiledConditionCache.get(cond);
        allowed =
          meta?.currenciesUpper !== undefined
            ? meta.currenciesUpper.has(upper)
            : list.some((c) => c.toUpperCase() === upper);
      }
      return cond.operator === "in" ? allowed : !allowed;
    }
    case "utm_param": {
      const utm = idx.raw.utm;
      const actual = utm && Object.hasOwn(utm, cond.param) ? utm[cond.param] : undefined;
      return matchStringOperator(actual, cond.operator, cond.value, cond.values);
    }
    case "group":
      // `not` is NOR: true only when every child is known false.
      return combineTruth(cond.match, cond.conditions, (child) =>
        evaluateCondition(child, idx, depth + 1),
      );
  }
}

function sanitizeCachedValue(raw: string): string | null {
  const out: string[] = [];
  let nonBlank = false;
  for (const char of raw) {
    if (UNSAFE_COPY_CHAR.test(char)) continue;
    if (!nonBlank && char.trim().length > 0) {
      nonBlank = true;
    }
    if (out.length < MAX_COPY_SCALARS) {
      out.push(char);
    } else if (nonBlank) {
      break;
    }
  }
  return nonBlank ? out.join("") : null;
}

function getCachedTokenValue(cacheKey: string, raw: string, idx: IndexedContext): string | null {
  const cached = idx.copyTokenCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const sanitized = sanitizeCachedValue(raw);
  idx.copyTokenCache.set(cacheKey, sanitized);
  return sanitized;
}

function appendSanitized(segment: string, out: string[]): void {
  for (const char of segment) {
    if (out.length >= MAX_COPY_SCALARS) break;
    if (!UNSAFE_COPY_CHAR.test(char)) {
      out.push(char);
    }
  }
}

function appendResolvedToken(token: string, idx: IndexedContext, out: string[]): void {
  const body = token.slice(2, -2);
  const bar = body.indexOf("|");
  const name = (bar === -1 ? body : body.slice(0, bar)).trim();
  const fallback = bar === -1 ? "" : body.slice(bar + 1).trim();
  let resolved: string | null = null;
  if (name === "cart.currency") {
    resolved = getCachedTokenValue("cart.currency", idx.raw.cart.currencyCode, idx);
  } else if (name === "cart.item_count") {
    resolved = String(idx.totalQuantity);
  } else {
    const key = /^metadata\.([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63})$/.exec(name)?.[1];
    if (!key) {
      appendSanitized(token, out);
      return;
    }
    const metadata = idx.raw.metadata;
    if (metadata && Object.hasOwn(metadata, key)) {
      resolved = getCachedTokenValue(`metadata:${key}`, metadata[key] ?? "", idx);
    }
  }
  if (resolved !== null) {
    for (const char of resolved) {
      if (out.length >= MAX_COPY_SCALARS) break;
      out.push(char);
    }
  } else {
    appendSanitized(fallback, out);
  }
}

// Scan only the original template. Memoize sanitized values per key so repeated
// blank/large tokens stay linear in O(|template| + sum(|unique values|)).
function resolveTemplate(template: string, idx: IndexedContext): string {
  let offset = 0;
  const out: string[] = [];
  while (offset < template.length && out.length < MAX_COPY_SCALARS) {
    const open = template.indexOf("{{", offset);
    const close = open === -1 ? -1 : template.indexOf("}}", open + 2);
    appendSanitized(template.slice(offset, close === -1 ? template.length : open), out);
    if (close === -1 || out.length >= MAX_COPY_SCALARS) break;
    offset = close + 2;
    appendResolvedToken(template.slice(open, offset), idx, out);
  }
  return out.join("");
}

export function resolveCopy(
  copy: CopyOverride | undefined,
  idx: IndexedContext,
): CopyOverride | undefined {
  if (!copy) return undefined;
  const resolved: Partial<Record<keyof CopyOverride, string>> = {};
  let hasFields = false;
  for (const key of ["heading", "subheading", "ctaLabel", "badge"] as const) {
    const template = copy[key];
    if (template === undefined) continue;
    const value = resolveTemplate(template, idx);
    if (value.trim()) {
      resolved[key] = value;
      hasFields = true;
    }
  }
  return hasFields ? resolved : undefined;
}

function copyFields(copy: CopyOverride | undefined) {
  return copy ? { copyOverride: copy } : {};
}

export function highestValueLine(lines: readonly CartLine[]): CartLine | undefined {
  let topLine: CartLine | undefined;
  for (const line of lines) {
    if (
      !topLine ||
      line.unitPriceCents > topLine.unitPriceCents ||
      (line.unitPriceCents === topLine.unitPriceCents &&
        compareStrings(line.productId, topLine.productId) < 0)
    ) {
      topLine = line;
    }
  }
  return topLine;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasUnsupportedJsonValue(value: unknown, depth: number): boolean {
  if (depth > 128) return true;
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "string") return hasLoneSurrogate(value);
  if (Array.isArray(value)) {
    return value.some((entry) => hasUnsupportedJsonValue(entry, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(
      ([k, v]) => hasLoneSurrogate(k) || hasUnsupportedJsonValue(v, depth + 1),
    );
  }
  return false;
}

function parseReferences(raw: string): string[] {
  const value = raw.trim();
  if (!value.startsWith("[")) return value ? [value] : [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && !hasUnsupportedJsonValue(parsed, 1)) {
      return parsed.flatMap((entry: unknown) =>
        typeof entry === "string" && entry.trim() ? [entry.trim()] : [],
      );
    }
  } catch {
    // Malformed reference lists are ignored.
  }
  return [];
}

export function byBestseller(a: CatalogCandidate, b: CatalogCandidate): number {
  return (
    (a.bestsellerRank ?? Number.MAX_SAFE_INTEGER) - (b.bestsellerRank ?? Number.MAX_SAFE_INTEGER) ||
    compareStrings(a.variantId, b.variantId)
  );
}

/** The distinct ids a `metafield_references` action reads from the cart's metafields, in encounter order. */
export function metafieldReferenceIds(
  action: Extract<RuleAction, { type: "metafield_references" }>,
  lines: readonly CartLine[],
): string[] {
  const top = action.source === "highest_value_item" ? highestValueLine(lines) : undefined;
  const refs = new Set<string>();
  for (const line of top ? [top] : lines) {
    for (const field of line.metafields ?? []) {
      if (field.namespace !== action.namespace || field.key !== action.key) continue;
      for (const id of parseReferences(field.value)) refs.add(id);
    }
  }
  return [...refs];
}

function* referencedVariants(
  action: Extract<RuleAction, { type: "metafield_references" }>,
  idx: IndexedContext,
): Generator<string> {
  const byProduct = action.referenceType === "product" ? getCatalogByProductId(idx) : undefined;
  const byVariant = action.referenceType === "product" ? undefined : getCatalogByVariantId(idx);
  for (const id of metafieldReferenceIds(action, idx.raw.cart.lines)) {
    if (byProduct !== undefined) {
      const productItems = byProduct.get(id);
      if (!productItems) continue;
      const items = action.includeUnavailable
        ? productItems
        : productItems.filter((item) => item.available);
      for (const item of items.toSorted(byBestseller)) yield item.variantId;
    } else if (action.includeUnavailable || byVariant!.get(id)?.available !== false) {
      yield id;
    }
  }
}

export function executeAction(
  action: RuleAction,
  sourceRuleId: string,
  idx: IndexedContext,
  alreadySeen: ReadonlySet<string>,
  copy: CopyOverride | undefined,
): RankedCandidate[] {
  if (action.type === "no_products") return [];
  const presentation = {
    ...copyFields(copy),
    ...(action.attributeBinding === undefined
      ? {}
      : { attributeBinding: cloneAttributeBinding(action.attributeBinding) }),
    customAttributes: action.customAttributes ? [...action.customAttributes] : [],
  };
  const excludeInCart = action.excludeInCart ?? true;

  switch (action.type) {
    case "static_variants": {
      const out: RankedCandidate[] = [];
      for (let i = 0; i < action.variantIds.length; i++) {
        const variantId = action.variantIds[i]!;
        if (excludeInCart && idx.variantIds.has(variantId)) {
          continue;
        }
        if (alreadySeen.has(variantId)) {
          continue;
        }
        const candidate: RankedCandidate = {
          variantId,
          sourceRuleId,
          actionType: "static_variants",
          score: 1 / (i + 1),
          ...presentation,
          ...(action.badge !== undefined ? { badge: action.badge } : {}),
          ...(action.discountPercent !== undefined
            ? { discountPercent: action.discountPercent }
            : {}),
        };
        out.push(candidate);
      }
      return out;
    }

    case "metafield_references": {
      const ids = new Set<string>();
      for (const id of referencedVariants(action, idx)) {
        if ((excludeInCart && idx.variantIds.has(id)) || alreadySeen.has(id)) continue;
        ids.add(id);
        if (ids.size === action.limit) break;
      }
      return [...ids].map((variantId, rank) => ({
        variantId,
        sourceRuleId,
        actionType: "metafield_references",
        score: 1 / (rank + 1),
        ...presentation,
        ...(action.badge !== undefined ? { badge: action.badge } : {}),
      }));
    }

    case "collection_filter": {
      const collectionItems = getCatalogByCollectionId(idx).get(action.collectionId);
      if (!collectionItems || collectionItems.length === 0) return [];
      const matching = collectionItems.filter((item) => {
        if (action.minPriceCents !== undefined && item.priceCents < action.minPriceCents)
          return false;
        if (action.maxPriceCents !== undefined && item.priceCents > action.maxPriceCents)
          return false;
        if (!action.includeUnavailable && !item.available) return false;
        if (excludeInCart && idx.variantIds.has(item.variantId)) return false;
        if (alreadySeen.has(item.variantId)) return false;
        return true;
      });

      const sortBy = action.sortBy ?? "bestselling";
      const sorted = matching.toSorted((a, b) => {
        let cmp = 0;
        switch (sortBy) {
          case "price_asc":
            cmp = a.priceCents - b.priceCents;
            break;
          case "price_desc":
            cmp = b.priceCents - a.priceCents;
            break;
          case "manual":
            cmp =
              (a.manualOrder ?? Number.MAX_SAFE_INTEGER) -
              (b.manualOrder ?? Number.MAX_SAFE_INTEGER);
            break;
          case "bestselling":
            return byBestseller(a, b);
        }
        return cmp !== 0 ? cmp : compareStrings(a.variantId, b.variantId);
      });

      const limit = action.limit ?? sorted.length;
      return sorted.slice(0, limit).map((item, rank) => ({
        variantId: item.variantId,
        sourceRuleId,
        actionType: "collection_filter",
        score: 1 / (rank + 1),
        ...presentation,
        ...(action.badge !== undefined ? { badge: action.badge } : {}),
      }));
    }

    case "copurchase": {
      const edges = idx.raw.copurchaseEdges ?? [];
      if (edges.length === 0 || idx.raw.cart.lines.length === 0) {
        return [];
      }

      const sourceProducts = new Set<string>();
      if (action.source === "highest_value_item") {
        const topLine = highestValueLine(idx.raw.cart.lines);
        if (topLine) {
          sourceProducts.add(topLine.productId);
        }
      } else {
        for (const pid of idx.productIds) {
          sourceProducts.add(pid);
        }
      }

      const minConfidence = action.minConfidence ?? 0;
      const minSupport = action.minSupport ?? 0;

      // Aggregate scores deterministically per candidate variant across matching source products.
      const bestByVariant = new Map<string, number>();
      for (const edge of edges) {
        if (!sourceProducts.has(edge.sourceProductId)) continue;
        // NaN or Infinity would make the comparator below inconsistent and the ranking order-dependent.
        if (
          !Number.isFinite(edge.confidence) ||
          !Number.isFinite(edge.support) ||
          !Number.isFinite(edge.cooccurrenceCount)
        )
          continue;
        if (edge.confidence < minConfidence || edge.support < minSupport) continue;
        if (excludeInCart && idx.variantIds.has(edge.targetVariantId)) continue;
        if (alreadySeen.has(edge.targetVariantId)) continue;

        const safeCount = Math.max(0, edge.cooccurrenceCount);
        const score = edge.confidence * (1 + Math.log1p(safeCount) * 0.01);
        if (!Number.isFinite(score)) continue;
        const prev = bestByVariant.get(edge.targetVariantId);
        if (prev === undefined || score > prev) {
          bestByVariant.set(edge.targetVariantId, score);
        }
      }

      const ranked = [...bestByVariant.entries()].toSorted((a, b) => {
        const diff = b[1] - a[1];
        return diff !== 0 ? diff : compareStrings(a[0], b[0]);
      });

      const limit = action.limit ?? ranked.length;
      return ranked.slice(0, limit).map(([variantId, score]) => ({
        variantId,
        sourceRuleId,
        actionType: "copurchase",
        score,
        ...presentation,
        ...(action.badge !== undefined ? { badge: action.badge } : {}),
      }));
    }

    case "variant_upgrade": {
      const out: RankedCandidate[] = [];
      for (const mapping of action.upgrades) {
        if (excludeInCart && idx.variantIds.has(mapping.toVariantId)) {
          continue;
        }
        if (alreadySeen.has(mapping.toVariantId)) {
          continue;
        }
        // Every specified selector on the upgrade mapping must match (AND semantics),
        // and a line can never self-upgrade to its own variantId.
        const matchedLine = idx.raw.cart.lines.find((line) => {
          if (line.variantId === mapping.toVariantId) {
            return false;
          }
          if (mapping.fromVariantId !== undefined && line.variantId !== mapping.fromVariantId) {
            return false;
          }
          if (
            mapping.fromProductTag !== undefined &&
            (line.tags === undefined || !line.tags.includes(mapping.fromProductTag))
          ) {
            return false;
          }
          return true;
        });

        if (!matchedLine) {
          continue;
        }

        out.push({
          variantId: mapping.toVariantId,
          sourceRuleId,
          actionType: "variant_upgrade",
          score: 1,
          ...presentation,
          upgradeFromVariantId: matchedLine.variantId,
          ...(mapping.priceDeltaCents !== undefined
            ? { priceDeltaCents: mapping.priceDeltaCents }
            : {}),
          ...(mapping.label !== undefined ? { badge: mapping.label } : {}),
        });
      }
      return out;
    }
  }
}

/**
 * Pure, deterministic ruleset evaluator. Never mutates `ruleset` or `context`.
 */
interface RulesetPlan {
  /** Validated rules in evaluation order. */
  readonly rules: readonly Rule[];
}

// Validation and priority sorting depend only on the ruleset, so a deeply immutable one (the tenant snapshot cache
// freezes every ruleset it serves) is planned once instead of on every render.
const rulesetPlans = new WeakMap<Ruleset, RulesetPlan>();

/** Most objects `isDeeplyFrozen` visits before it gives up and treats the graph as mutable (uncached). */
const MAX_FROZEN_CHECK_NODES = 65_536;

/**
 * True only when every reachable object and array is frozen; a frozen graph can never change, so a proof is final.
 * Walks an explicit stack, so a deeply nested graph cannot overflow the call stack, and answers false past
 * `MAX_FROZEN_CHECK_NODES` objects, which only skips the plan cache.
 */
function isDeeplyFrozen(root: unknown): boolean {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    if (++visited > MAX_FROZEN_CHECK_NODES || !Object.isFrozen(value)) return false;
    seen.add(value);
    for (const child of Array.isArray(value) ? value : Object.values(value)) stack.push(child);
  }
  return true;
}

function buildRulesetPlan(ruleset: Ruleset): RulesetPlan {
  const astErrors = validateRulesetAst(ruleset);
  if (astErrors.length > 0) {
    throw new Error(`Invalid ruleset AST (${ruleset.id}): ${astErrors.join("; ")}`);
  }
  // Deterministic ordering by explicit priority ascending, preserving definition order on tie.
  const rules = ruleset.rules
    .map((rule, originalIndex) => ({ rule, originalIndex }))
    .toSorted((a, b) => {
      const priorityDiff = (a.rule.priority ?? 0) - (b.rule.priority ?? 0);
      return priorityDiff !== 0 ? priorityDiff : a.originalIndex - b.originalIndex;
    })
    .map(({ rule }) => rule);
  return { rules };
}

export function rulesetPlan(ruleset: Ruleset): RulesetPlan {
  // A cache hit is only possible for a graph already proven deeply frozen, so hits skip the recursive check.
  const cached = rulesetPlans.get(ruleset);
  if (cached) return cached;
  if (!isDeeplyFrozen(ruleset)) return buildRulesetPlan(ruleset);
  const plan = buildRulesetPlan(ruleset);
  for (const rule of plan.rules) compileConditionTree(rule.conditions);
  rulesetPlans.set(ruleset, plan);
  return plan;
}

export function evaluateRuleset(ruleset: Ruleset, context: EvaluationContext): EvaluationResult {
  const startMs = performance.now();

  const plan = rulesetPlan(ruleset);

  validateInventory(context.cart.lines, "context.cart.lines");
  validateInventory(context.catalog ?? [], "context.catalog");

  if (!ruleset.enabled) {
    return {
      rulesetId: ruleset.id,
      matchedRuleIds: [],
      usedFallback: false,
      candidates: [],
      evaluationTimeMs: performance.now() - startMs,
    };
  }

  const idx = buildIndexedContext(context);
  const maxResults = ruleset.maxResults ?? DEFAULT_MAX_RESULTS;

  const matchedRuleIds: string[] = [];
  const seenVariants = new Set<string>();
  const candidates: RankedCandidate[] = [];
  let firstCopy: CopyOverride | undefined;

  for (const rule of plan.rules) {
    // A full result set can still be suppressed by a later rule.
    if (candidates.length >= maxResults && rule.action.type !== "no_products") continue;
    const matched =
      rule.conditions.length === 0 ||
      combineTruth(rule.match, rule.conditions, (cond) => evaluateCondition(cond, idx, 1)) === true;

    if (!matched) {
      continue;
    }

    matchedRuleIds.push(rule.id);
    if (rule.action.type === "no_products") {
      return {
        rulesetId: ruleset.id,
        matchedRuleIds,
        usedFallback: false,
        candidates: [],
        evaluationTimeMs: performance.now() - startMs,
      };
    }
    const copy = resolveCopy(rule.action.copyOverride, idx);
    firstCopy ??= copy;
    const produced = executeAction(rule.action, rule.id, idx, seenVariants, copy);
    for (const candidate of produced) {
      if (candidates.length >= maxResults) {
        break;
      }
      if (seenVariants.has(candidate.variantId)) {
        continue;
      }
      seenVariants.add(candidate.variantId);
      candidates.push(candidate);
    }

    if (rule.stopOnMatch) {
      break;
    }
  }

  let usedFallback = false;
  if (candidates.length === 0 && ruleset.fallbackAction) {
    if (ruleset.fallbackAction.type === "no_products") {
      firstCopy = undefined;
    } else {
      const fallbackCopy = resolveCopy(ruleset.fallbackAction.copyOverride, idx);
      const fallbackProduced = executeAction(
        ruleset.fallbackAction,
        "__fallback__",
        idx,
        seenVariants,
        fallbackCopy,
      );
      for (const candidate of fallbackProduced) {
        if (candidates.length >= maxResults) {
          break;
        }
        if (seenVariants.has(candidate.variantId)) {
          continue;
        }
        seenVariants.add(candidate.variantId);
        candidates.push(candidate);
      }
      usedFallback = candidates.length > 0;
      if (usedFallback) {
        firstCopy ??= fallbackCopy;
      }
    }
  }

  return {
    rulesetId: ruleset.id,
    matchedRuleIds,
    usedFallback,
    candidates,
    ...copyFields(firstCopy),
    evaluationTimeMs: performance.now() - startMs,
  };
}
