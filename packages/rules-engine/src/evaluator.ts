import type {
  CartLine,
  Condition,
  EvaluationContext,
  EvaluationResult,
  RankedCandidate,
  RuleAction,
  Ruleset,
  SetOperator,
  StringOperator,
} from "./types.ts";

export const MAX_AST_DEPTH = 6;
const DEFAULT_MAX_RESULTS = 12;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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

function validateAction(action: RuleAction, path: string, errors: string[]): void {
  switch (action.type) {
    case "static_variants":
      if (action.variantIds.length === 0) {
        errors.push(`${path}: static_variants requires at least one variantId`);
      }
      break;
    case "collection_filter":
    case "copurchase":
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
): void {
  if (depth > MAX_AST_DEPTH) {
    errors.push(`${path}: condition nesting exceeds max AST depth (${MAX_AST_DEPTH})`);
    return;
  }

  for (let i = 0; i < conditions.length; i++) {
    const cond = conditions[i]!;
    const condPath = `${path}[${i}]`;
    switch (cond.type) {
      case "cart_subtotal":
        if (cond.minCents === undefined && cond.maxCents === undefined) {
          errors.push(`${condPath}: cart_subtotal requires minCents and/or maxCents`);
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
      case "cart_line_count":
      case "customer_order_count":
        if (cond.min === undefined && cond.max === undefined) {
          errors.push(`${condPath}: ${cond.type} requires min and/or max`);
        }
        if (cond.min !== undefined && cond.max !== undefined && cond.min > cond.max) {
          errors.push(`${condPath}: min (${cond.min}) cannot exceed max (${cond.max})`);
        }
        break;
      case "line_attribute":
      case "utm_param":
        validateStringCondition(cond.operator, cond.value, cond.values, condPath, errors);
        break;
      case "group":
        validateConditions(cond.conditions, depth + 1, `${condPath}.conditions`, errors);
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
  const seenRuleIds = new Set<string>();
  for (let i = 0; i < ruleset.rules.length; i++) {
    const rule = ruleset.rules[i]!;
    if (!rule.id.trim()) {
      errors.push(`rules[${i}].id must be non-empty`);
    } else if (seenRuleIds.has(rule.id)) {
      errors.push(`duplicate rule id "${rule.id}"`);
    } else {
      seenRuleIds.add(rule.id);
    }
    validateConditions(rule.conditions, 1, `rules[${i}].conditions`, errors);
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

function getLineAttributeValue(line: CartLine, key: string): string | undefined {
  const attrs = line.attributes;
  if (!attrs) {
    return undefined;
  }
  for (const attr of attrs) {
    if (attr.key === key) {
      return attr.value;
    }
  }
  return undefined;
}

interface IndexedContext {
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
}

function buildIndexedContext(context: EvaluationContext): IndexedContext {
  const productIds = new Set<string>();
  const variantIds = new Set<string>();
  const collectionIds = new Set<string>();
  const lineTags = new Set<string>();
  const skus = new Set<string>();
  let totalQuantity = 0;

  for (const line of context.cart.lines) {
    productIds.add(line.productId);
    variantIds.add(line.variantId);
    totalQuantity += line.quantity;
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
  };
}

function evaluateCondition(cond: Condition, idx: IndexedContext, depth: number): boolean {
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
    case "line_attribute": {
      const lines = idx.raw.cart.lines;
      const scope = cond.scope ?? "any_line";
      const predicate = (line: CartLine): boolean =>
        matchStringOperator(
          getLineAttributeValue(line, cond.key),
          cond.operator,
          cond.value,
          cond.values,
        );
      switch (scope) {
        case "any_line":
          return lines.some(predicate);
        case "all_lines":
          return lines.length > 0 && lines.every(predicate);
        case "no_line":
          return lines.every((line) => !predicate(line));
      }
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
      if (!idx.upperCountryCode) {
        return cond.operator === "not_in";
      }
      const allowed = cond.countries.some((c) => c.toUpperCase() === idx.upperCountryCode);
      return cond.operator === "in" ? allowed : !allowed;
    }
    case "currency_code": {
      const allowed = cond.currencies.some((c) => c.toUpperCase() === idx.upperCurrencyCode);
      return cond.operator === "in" ? allowed : !allowed;
    }
    case "utm_param": {
      const actual = idx.raw.utm?.[cond.param];
      return matchStringOperator(actual, cond.operator, cond.value, cond.values);
    }
    case "group": {
      if (cond.match === "all") {
        return cond.conditions.every((child) => evaluateCondition(child, idx, depth + 1));
      }
      if (cond.match === "any") {
        return cond.conditions.some((child) => evaluateCondition(child, idx, depth + 1));
      }
      // NOR semantics: matches only when NONE of the child conditions match.
      return !cond.conditions.some((child) => evaluateCondition(child, idx, depth + 1));
    }
  }
}

function executeAction(
  action: RuleAction,
  sourceRuleId: string,
  idx: IndexedContext,
  alreadySeen: ReadonlySet<string>,
): RankedCandidate[] {
  const excludeInCart = action.excludeInCart ?? true;
  const customAttributes = action.customAttributes ? [...action.customAttributes] : [];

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
          customAttributes,
          ...(action.badge !== undefined ? { badge: action.badge } : {}),
          ...(action.discountPercent !== undefined
            ? { discountPercent: action.discountPercent }
            : {}),
        };
        out.push(candidate);
      }
      return out;
    }

    case "collection_filter": {
      const catalog = idx.raw.catalog ?? [];
      const matching = catalog.filter((item) => {
        if (!item.collectionIds.includes(action.collectionId)) return false;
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
            cmp =
              (a.bestsellerRank ?? Number.MAX_SAFE_INTEGER) -
              (b.bestsellerRank ?? Number.MAX_SAFE_INTEGER);
            break;
        }
        return cmp !== 0 ? cmp : compareStrings(a.variantId, b.variantId);
      });

      const limit = action.limit ?? sorted.length;
      return sorted.slice(0, limit).map((item, rank) => ({
        variantId: item.variantId,
        sourceRuleId,
        actionType: "collection_filter",
        score: 1 / (rank + 1),
        customAttributes,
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
        let topLine: CartLine | undefined;
        for (const line of idx.raw.cart.lines) {
          if (
            !topLine ||
            line.unitPriceCents > topLine.unitPriceCents ||
            (line.unitPriceCents === topLine.unitPriceCents &&
              compareStrings(line.productId, topLine.productId) < 0)
          ) {
            topLine = line;
          }
        }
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
        if (edge.confidence < minConfidence || edge.support < minSupport) continue;
        if (excludeInCart && idx.variantIds.has(edge.targetVariantId)) continue;
        if (alreadySeen.has(edge.targetVariantId)) continue;

        const safeCount = Math.max(0, edge.cooccurrenceCount);
        const score = edge.confidence * (1 + Math.log1p(safeCount) * 0.01);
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
        customAttributes,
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
          customAttributes,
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
export function evaluateRuleset(ruleset: Ruleset, context: EvaluationContext): EvaluationResult {
  const startMs = performance.now();

  const astErrors = validateRulesetAst(ruleset);
  if (astErrors.length > 0) {
    throw new Error(`Invalid ruleset AST (${ruleset.id}): ${astErrors.join("; ")}`);
  }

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

  // Deterministic ordering by explicit priority ascending, preserving definition order on tie.
  const orderedRules = ruleset.rules
    .map((rule, originalIndex) => ({ rule, originalIndex }))
    .toSorted((a, b) => {
      const priorityDiff = (a.rule.priority ?? 0) - (b.rule.priority ?? 0);
      return priorityDiff !== 0 ? priorityDiff : a.originalIndex - b.originalIndex;
    });

  const matchedRuleIds: string[] = [];
  const seenVariants = new Set<string>();
  const candidates: RankedCandidate[] = [];

  for (const { rule } of orderedRules) {
    const matched =
      rule.conditions.length === 0
        ? true
        : rule.match === "all"
          ? rule.conditions.every((cond) => evaluateCondition(cond, idx, 1))
          : rule.conditions.some((cond) => evaluateCondition(cond, idx, 1));

    if (!matched) {
      continue;
    }

    matchedRuleIds.push(rule.id);
    const produced = executeAction(rule.action, rule.id, idx, seenVariants);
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

    if (rule.stopOnMatch || candidates.length >= maxResults) {
      break;
    }
  }

  let usedFallback = false;
  if (candidates.length === 0 && ruleset.fallbackAction) {
    const fallbackProduced = executeAction(
      ruleset.fallbackAction,
      "__fallback__",
      idx,
      seenVariants,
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
  }

  return {
    rulesetId: ruleset.id,
    matchedRuleIds,
    usedFallback,
    candidates,
    evaluationTimeMs: performance.now() - startMs,
  };
}
