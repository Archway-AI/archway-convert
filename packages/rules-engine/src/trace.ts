// Explains a ruleset evaluation step by step. Every decision reuses the evaluator's own helpers, so the trace
// result is the evaluation result; the explanation layer only re-reads inputs to say why. Details never echo
// cart/line attribute, metafield, UTM, discount-code or customer-tag values from the context.
import {
  DEFAULT_MAX_RESULTS,
  buildIndexedContext,
  byBestseller,
  combineTruth,
  evaluateCondition,
  executeAction,
  highestValueLine,
  instant,
  metafieldReferenceIds,
  resolveCopy,
  rulesetPlan,
  validateInventory,
  type IndexedContext,
  type Truth,
} from "./evaluator.ts";
import type {
  CatalogCandidate,
  Condition,
  CopyOverride,
  EvaluationContext,
  RankedCandidate,
  RuleAction,
  Ruleset,
  SetOperator,
} from "./types.ts";

export type DroppedCandidateReason =
  | "already_in_cart"
  | "duplicate_variant"
  | "out_of_stock"
  | "price_out_of_range"
  | "collection_mismatch"
  | "below_confidence_threshold"
  | "below_support_threshold"
  | "no_matching_cart_line"
  | "max_results_reached"
  | "action_limit_reached"
  | "no_products_suppression"
  | "no_matching_catalog_items";

export interface ConditionTrace {
  readonly type: Condition["type"];
  readonly passed: boolean;
  /** True when the engine never evaluates this node because an earlier sibling decided its parent. */
  readonly shortCircuited?: boolean;
  readonly detail: string;
  readonly conditions?: readonly ConditionTrace[];
}

export interface DroppedCandidate {
  readonly variantId?: string;
  readonly reason: DroppedCandidateReason;
  readonly detail?: string;
}

export interface ActionTrace {
  readonly actionType: RuleAction["type"];
  readonly accepted: readonly { readonly variantId: string; readonly score: number }[];
  readonly dropped: readonly DroppedCandidate[];
  readonly suppressedAll?: boolean;
}

export type RuleTraceStatus =
  "matched" | "not_matched" | "skipped_max_results" | "skipped_after_stop";

export interface RuleTrace {
  readonly ruleId: string;
  readonly priority: number;
  readonly match: "all" | "any";
  readonly status: RuleTraceStatus;
  readonly conditions: readonly ConditionTrace[];
  readonly action?: ActionTrace;
}

export interface RulesetTraceResult {
  readonly rulesetId: string;
  readonly enabled: boolean;
  readonly matchedRuleIds: readonly string[];
  readonly usedFallback: boolean;
  readonly suppressedByRuleId?: string;
  readonly candidates: readonly RankedCandidate[];
  readonly copyOverride?: CopyOverride;
  readonly evaluationTimeMs: number;
  readonly rules: readonly RuleTrace[];
  readonly fallback?: ActionTrace;
}

const list = (values: readonly string[]): string => `[${values.join(", ")}]`;

function bounds(min: number | undefined, max: number | undefined): string {
  return [min === undefined ? "" : `min=${min}`, max === undefined ? "" : `max=${max}`]
    .filter(Boolean)
    .join(" ");
}

function setDetail(
  label: string,
  haystack: ReadonlySet<string>,
  needles: readonly string[],
  operator: SetOperator,
): string {
  const present = needles.filter((needle) => haystack.has(needle));
  const missing = needles.filter((needle) => !haystack.has(needle));
  return `operator=${operator}; ${present.length}/${needles.length} ${label} in cart; missing=${list(missing)}`;
}

function scopedTotal(
  cond: Extract<Condition, { type: "scoped_cart_quantity" | "scoped_cart_subtotal" }>,
  idx: IndexedContext,
): bigint {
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
  return total;
}

function conditionDetail(cond: Condition, idx: IndexedContext, passed: boolean): string {
  const raw = idx.raw;
  switch (cond.type) {
    case "cart_contains_product":
      return setDetail("productIds", idx.productIds, cond.productIds, cond.operator);
    case "cart_contains_variant":
      return setDetail("variantIds", idx.variantIds, cond.variantIds, cond.operator);
    case "cart_contains_collection":
      return setDetail("collectionIds", idx.collectionIds, cond.collectionIds, cond.operator);
    case "cart_contains_tag":
      return setDetail("tags", idx.lineTags, cond.tags, cond.operator);
    case "cart_contains_sku":
      return setDetail("skus", idx.skus, cond.skus, cond.operator);
    case "date_window": {
      const window = `after=${cond.afterIso ?? "-"} before=${cond.beforeIso ?? "-"}`;
      if (instant(raw.nowIso) === undefined) return `nowIso missing or invalid; ${window}`;
      return `now=${raw.nowIso} ${passed ? "inside" : "outside"} window ${window}`;
    }
    case "cart_attribute": {
      const present =
        raw.cartAttributes?.some((attr) => attr.key === cond.key && attr.value.length > 0) ?? false;
      return `cart attribute "${cond.key}" ${present ? "present" : "absent"}; operator=${cond.operator}; value redacted`;
    }
    case "discount_code": {
      const applied = raw.appliedDiscountCodes?.length ?? 0;
      return `${applied} discount code(s) applied; operator=${cond.operator}; codes redacted`;
    }
    case "scoped_cart_quantity":
    case "scoped_cart_subtotal": {
      const scope = [
        cond.requiredTag === undefined ? "" : `tag=${cond.requiredTag}`,
        cond.requiredCollectionId === undefined ? "" : `collection=${cond.requiredCollectionId}`,
      ]
        .filter(Boolean)
        .join(" ");
      const label = cond.type === "scoped_cart_quantity" ? "quantity" : "subtotalCents";
      const range =
        cond.type === "scoped_cart_quantity"
          ? bounds(cond.min, cond.max)
          : bounds(cond.minCents, cond.maxCents);
      return `scoped ${label}=${scopedTotal(cond, idx)} (${scope || "all lines"}); required ${range}`;
    }
    case "customer_total_spent": {
      const spent = raw.customer?.totalSpentCents;
      if (spent === undefined) return "customer total spent unknown";
      const side =
        cond.minCents !== undefined && spent < cond.minCents
          ? "below minCents"
          : cond.maxCents !== undefined && spent > cond.maxCents
            ? "above maxCents"
            : "within range";
      return `customer total spent ${side} (${bounds(cond.minCents, cond.maxCents)}); amount redacted`;
    }
    case "cart_subtotal":
      return `subtotalCents=${raw.cart.subtotalCents}; required ${bounds(cond.minCents, cond.maxCents)}`;
    case "cart_line_count": {
      const mode = cond.mode ?? "distinct_lines";
      const count = mode === "total_quantity" ? idx.totalQuantity : idx.distinctLineCount;
      return `${mode}=${count}; required ${bounds(cond.min, cond.max)}`;
    }
    case "inventory_level": {
      const scope = cond.scope ?? "any_matching";
      const target = cond.variantIds ? `variantIds=${list(cond.variantIds)}` : "cart lines";
      return `scope=${scope} over ${target}; required ${bounds(cond.min, cond.max)}`;
    }
    case "product_metafield":
    case "line_attribute": {
      const lines = raw.cart.lines;
      const field =
        cond.type === "product_metafield"
          ? `metafield ${cond.namespace}.${cond.key}`
          : `line attribute "${cond.key}"`;
      const withField = lines.filter((line) =>
        cond.type === "product_metafield"
          ? line.metafields?.some((m) => m.namespace === cond.namespace && m.key === cond.key)
          : line.attributes?.some((a) => a.key === cond.key),
      ).length;
      return `scope=${cond.scope ?? "any_line"}; ${field} on ${withField}/${lines.length} line(s); operator=${cond.operator}; values redacted`;
    }
    case "customer_tag": {
      const matched = cond.tags.filter((tag) => idx.customerTags.has(tag)).length;
      return `operator=${cond.operator}; ${matched}/${cond.tags.length} listed tag(s) on customer`;
    }
    case "customer_subscriber":
      return `subscriber=${Boolean(raw.customer?.isSubscriber)}; required=${cond.isSubscriber}`;
    case "customer_order_count":
      return `orderCount=${raw.customer?.orderCount ?? 0}; required ${bounds(cond.min, cond.max)}`;
    case "country_code":
      return `country=${idx.upperCountryCode ?? "unknown"}; operator=${cond.operator} ${list(cond.countries)}`;
    case "currency_code":
      return `currency=${idx.upperCurrencyCode}; operator=${cond.operator} ${list(cond.currencies)}`;
    case "utm_param": {
      const present = (raw.utm?.[cond.param]?.length ?? 0) > 0;
      return `${cond.param} ${present ? "present" : "absent"}; operator=${cond.operator}; value redacted`;
    }
    case "group":
      return `match=${cond.match}; ${cond.conditions.length} child condition(s)`;
  }
}

interface TracedConditions {
  readonly conditions: ConditionTrace[];
  readonly truth: Truth;
}

/**
 * Mirrors the engine's Kleene short-circuit: `all` stops at the first known failure, `any` and `not` at the
 * first known pass. An unknown child never decides its parent, and `passed` reports it as `false`.
 */
function traceConditions(
  match: "all" | "any" | "not",
  conditions: readonly Condition[],
  idx: IndexedContext,
  depth: number,
): TracedConditions {
  const traces: ConditionTrace[] = [];
  const truth = combineTruth(match, conditions, (cond) => {
    const node = traceCondition(cond, idx, depth);
    traces.push(node.trace);
    return node.truth;
  });
  for (const cond of conditions.slice(traces.length))
    traces.push({ ...traceCondition(cond, idx, depth).trace, shortCircuited: true });
  return { conditions: traces, truth };
}

function traceCondition(
  cond: Condition,
  idx: IndexedContext,
  depth: number,
): { trace: ConditionTrace; truth: Truth } {
  const truth = evaluateCondition(cond, idx, depth);
  const passed = truth === true;
  const base = { type: cond.type, passed, detail: conditionDetail(cond, idx, passed) };
  if (cond.type !== "group") return { trace: base, truth };
  const children = traceConditions(cond.match, cond.conditions, idx, depth + 1);
  return { trace: { ...base, conditions: children.conditions }, truth };
}

type Drop = DroppedCandidate;

function excluded(
  variantId: string,
  excludeInCart: boolean,
  idx: IndexedContext,
  seen: ReadonlySet<string>,
): Drop | undefined {
  if (excludeInCart && idx.variantIds.has(variantId))
    return { variantId, reason: "already_in_cart" };
  if (seen.has(variantId))
    return { variantId, reason: "duplicate_variant", detail: "already offered by an earlier rule" };
  return undefined;
}

/** Why the action discarded inputs before ranking. `produced` is the action's real output. */
function actionDrops(
  action: Exclude<RuleAction, { type: "no_products" }>,
  idx: IndexedContext,
  seen: ReadonlySet<string>,
  produced: readonly RankedCandidate[],
): Drop[] {
  const drops: Drop[] = [];
  const excludeInCart = action.excludeInCart ?? true;
  const kept = new Set(produced.map((c) => c.variantId));
  const limitDrops = (ids: Iterable<string>, limit: number | undefined) => {
    for (const variantId of ids) {
      if (!kept.has(variantId))
        drops.push({ variantId, reason: "action_limit_reached", detail: `limit=${limit}` });
    }
  };
  switch (action.type) {
    case "static_variants": {
      for (const variantId of action.variantIds) {
        const drop = excluded(variantId, excludeInCart, idx, seen);
        if (drop) drops.push(drop);
      }
      return drops;
    }
    case "metafield_references": {
      const refs = metafieldReferenceIds(action, idx.raw.cart.lines);
      if (refs.length === 0) {
        drops.push({
          reason: "no_matching_cart_line",
          detail: `no cart line carries ${action.namespace}.${action.key}`,
        });
        return drops;
      }
      const catalog = idx.raw.catalog ?? [];
      const eligible: string[] = [];
      for (const id of refs) {
        const items: readonly Pick<CatalogCandidate, "variantId" | "available">[] =
          action.referenceType === "product"
            ? catalog.filter((item) => item.productId === id).toSorted(byBestseller)
            : [catalog.find((item) => item.variantId === id) ?? { variantId: id, available: true }];
        if (items.length === 0) {
          drops.push({
            reason: "no_matching_catalog_items",
            detail: `referenced product ${id} not in catalog`,
          });
          continue;
        }
        for (const item of items) {
          if (!action.includeUnavailable && !item.available) {
            drops.push({ variantId: item.variantId, reason: "out_of_stock" });
            continue;
          }
          const drop = excluded(item.variantId, excludeInCart, idx, seen);
          if (drop) drops.push(drop);
          else if (!eligible.includes(item.variantId)) eligible.push(item.variantId);
        }
      }
      limitDrops(eligible, action.limit);
      return drops;
    }
    case "collection_filter": {
      const catalog = idx.raw.catalog ?? [];
      if (catalog.length === 0) {
        drops.push({ reason: "no_matching_catalog_items", detail: "catalog is empty" });
        return drops;
      }
      const eligible: string[] = [];
      for (const item of catalog) {
        const { variantId, priceCents } = item;
        if (
          (action.minPriceCents !== undefined && priceCents < action.minPriceCents) ||
          (action.maxPriceCents !== undefined && priceCents > action.maxPriceCents)
        ) {
          drops.push({
            variantId,
            reason: "price_out_of_range",
            detail: `priceCents=${priceCents}; required ${bounds(action.minPriceCents, action.maxPriceCents)}`,
          });
        } else if (!item.collectionIds.includes(action.collectionId)) {
          drops.push({
            variantId,
            reason: "collection_mismatch",
            detail: `not in ${action.collectionId}`,
          });
        } else if (!action.includeUnavailable && !item.available) {
          drops.push({ variantId, reason: "out_of_stock" });
        } else {
          const drop = excluded(variantId, excludeInCart, idx, seen);
          if (drop) drops.push(drop);
          else eligible.push(variantId);
        }
      }
      if (eligible.length === 0)
        drops.push({
          reason: "no_matching_catalog_items",
          detail: `no catalog item qualifies for ${action.collectionId}`,
        });
      limitDrops(eligible, action.limit);
      return drops;
    }
    case "copurchase": {
      const edges = idx.raw.copurchaseEdges ?? [];
      if (idx.raw.cart.lines.length === 0) {
        drops.push({ reason: "no_matching_cart_line", detail: "cart is empty" });
        return drops;
      }
      if (edges.length === 0) {
        drops.push({ reason: "no_matching_catalog_items", detail: "no copurchase edges supplied" });
        return drops;
      }
      const sources =
        action.source === "highest_value_item"
          ? new Set([highestValueLine(idx.raw.cart.lines)!.productId])
          : idx.productIds;
      const minConfidence = action.minConfidence ?? 0;
      const minSupport = action.minSupport ?? 0;
      const eligible = new Set<string>();
      for (const edge of edges) {
        const variantId = edge.targetVariantId;
        if (!sources.has(edge.sourceProductId)) {
          drops.push({
            variantId,
            reason: "no_matching_cart_line",
            detail: "edge source product not a source line",
          });
        } else if (edge.confidence < minConfidence) {
          drops.push({
            variantId,
            reason: "below_confidence_threshold",
            detail: `confidence=${edge.confidence} < ${minConfidence}`,
          });
        } else if (edge.support < minSupport) {
          drops.push({
            variantId,
            reason: "below_support_threshold",
            detail: `support=${edge.support} < ${minSupport}`,
          });
        } else {
          const drop = excluded(variantId, excludeInCart, idx, seen);
          if (drop) drops.push(drop);
          else eligible.add(variantId);
        }
      }
      limitDrops([...eligible].toSorted(), action.limit);
      return drops;
    }
    case "variant_upgrade": {
      for (const mapping of action.upgrades) {
        const drop = excluded(mapping.toVariantId, excludeInCart, idx, seen);
        if (drop) drops.push(drop);
        else if (!kept.has(mapping.toVariantId))
          drops.push({
            variantId: mapping.toVariantId,
            reason: "no_matching_cart_line",
            detail: "no cart line satisfies the upgrade selector",
          });
      }
      return drops;
    }
  }
}

interface Merge {
  readonly candidates: RankedCandidate[];
  readonly seen: Set<string>;
  readonly maxResults: number;
}

/** The engine's merge loop, recording what it accepts and why it drops the rest. */
function mergeAction(
  action: RuleAction,
  sourceRuleId: string,
  idx: IndexedContext,
  merge: Merge,
  copy: CopyOverride | undefined,
): ActionTrace {
  if (action.type === "no_products")
    return { actionType: action.type, accepted: [], dropped: [], suppressedAll: true };
  const produced = executeAction(action, sourceRuleId, idx, merge.seen, copy);
  const dropped = actionDrops(action, idx, merge.seen, produced);
  const accepted: { variantId: string; score: number }[] = [];
  for (const candidate of produced) {
    if (merge.candidates.length >= merge.maxResults) {
      dropped.push({
        variantId: candidate.variantId,
        reason: "max_results_reached",
        detail: `maxResults=${merge.maxResults}`,
      });
      continue;
    }
    if (merge.seen.has(candidate.variantId)) {
      dropped.push({ variantId: candidate.variantId, reason: "duplicate_variant" });
      continue;
    }
    merge.seen.add(candidate.variantId);
    merge.candidates.push(candidate);
    accepted.push({ variantId: candidate.variantId, score: candidate.score });
  }
  return { actionType: action.type, accepted, dropped };
}

/** Pure and deterministic apart from `evaluationTimeMs`; produces the same candidates as `evaluateRuleset`. */
export function traceRuleset(ruleset: Ruleset, context: EvaluationContext): RulesetTraceResult {
  const startMs = performance.now();
  const plan = rulesetPlan(ruleset);
  validateInventory(context.cart.lines, "context.cart.lines");
  validateInventory(context.catalog ?? [], "context.catalog");
  const elapsed = () => performance.now() - startMs;

  if (!ruleset.enabled) {
    return {
      rulesetId: ruleset.id,
      enabled: false,
      matchedRuleIds: [],
      usedFallback: false,
      candidates: [],
      evaluationTimeMs: elapsed(),
      rules: [],
    };
  }

  const idx = buildIndexedContext(context);
  const merge: Merge = {
    candidates: [],
    seen: new Set(),
    maxResults: ruleset.maxResults ?? DEFAULT_MAX_RESULTS,
  };
  const matchedRuleIds: string[] = [];
  const rules: RuleTrace[] = [];
  let firstCopy: CopyOverride | undefined;
  let stopped = false;
  let suppressedByRuleId: string | undefined;

  for (const rule of plan.rules) {
    const head = { ruleId: rule.id, priority: rule.priority ?? 0, match: rule.match };
    if (stopped) {
      rules.push({ ...head, status: "skipped_after_stop", conditions: [] });
      continue;
    }
    if (merge.candidates.length >= merge.maxResults && rule.action.type !== "no_products") {
      rules.push({ ...head, status: "skipped_max_results", conditions: [] });
      continue;
    }
    const traced = traceConditions(rule.match, rule.conditions, idx, 1);
    const conditions = traced.conditions;
    const matched = rule.conditions.length === 0 || traced.truth === true;
    if (!matched) {
      rules.push({ ...head, status: "not_matched", conditions });
      continue;
    }
    matchedRuleIds.push(rule.id);
    if (rule.action.type === "no_products") {
      const dropped = merge.candidates.map((c) => ({
        variantId: c.variantId,
        reason: "no_products_suppression" as const,
        detail: `suppressed by rule ${rule.id}`,
      }));
      rules.push({
        ...head,
        status: "matched",
        conditions,
        action: { actionType: "no_products", accepted: [], dropped, suppressedAll: true },
      });
      merge.candidates.length = 0;
      firstCopy = undefined;
      suppressedByRuleId = rule.id;
      stopped = true;
      continue;
    }
    const copy = resolveCopy(rule.action.copyOverride, idx);
    firstCopy ??= copy;
    rules.push({
      ...head,
      status: "matched",
      conditions,
      action: mergeAction(rule.action, rule.id, idx, merge, copy),
    });
    if (rule.stopOnMatch) stopped = true;
  }

  let usedFallback = false;
  let fallback: ActionTrace | undefined;
  if (suppressedByRuleId === undefined && merge.candidates.length === 0 && ruleset.fallbackAction) {
    const action = ruleset.fallbackAction;
    if (action.type === "no_products") {
      firstCopy = undefined;
      fallback = { actionType: "no_products", accepted: [], dropped: [], suppressedAll: true };
    } else {
      const fallbackCopy = resolveCopy(action.copyOverride, idx);
      fallback = mergeAction(action, "__fallback__", idx, merge, fallbackCopy);
      usedFallback = merge.candidates.length > 0;
      if (usedFallback) firstCopy ??= fallbackCopy;
    }
  }

  return {
    rulesetId: ruleset.id,
    enabled: true,
    matchedRuleIds,
    usedFallback,
    ...(suppressedByRuleId === undefined ? {} : { suppressedByRuleId }),
    candidates: merge.candidates,
    ...(firstCopy === undefined ? {} : { copyOverride: firstCopy }),
    evaluationTimeMs: elapsed(),
    rules,
    ...(fallback === undefined ? {} : { fallback }),
  };
}
