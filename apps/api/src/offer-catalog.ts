import type { CatalogVariant, ConvertHostPort } from "@archwayai/convert-host";
import { mergeCatalogVariants } from "@archwayai/convert-host";
import {
  metafieldReferenceIds,
  type CartLine,
  type CatalogCandidate,
  type Condition,
  type RuleAction,
  type Ruleset,
} from "@archwayai/convert-rules-engine";

export const MAX_HYDRATED_VARIANTS = 200;
export const CATALOG_TIMEOUT_MS = 800;
const MAX_COLLECTIONS = 10;
const DEFAULT_COLLECTION_LIMIT = 50;
const MAX_REFERENCED_PRODUCTS = 50;
const MAX_CONDITION_DEPTH = 16;

/** Host data a ruleset reads, grouped by how the evaluator consumes it. */
export interface CatalogNeeds {
  /** Variants read by `inventory_level` conditions, in rule-priority order. */
  readonly inventoryVariantIds: readonly string[];
  /** Variants named by `metafield_references` actions that must still be checked for availability. */
  readonly referencedVariantIds: readonly string[];
  readonly collectionIds: readonly string[];
  readonly productIds: readonly string[];
  /** Everything the actions read, in evaluator order (rules by priority, then definition order; fallback last). */
  readonly actionNeeds: readonly ActionNeed[];
}

export type ActionNeed =
  | { readonly kind: "variant"; readonly id: string }
  | { readonly kind: "collection"; readonly id: string; readonly limit?: number }
  | { readonly kind: "product"; readonly id: string };

function visitInventoryConditions(
  conditions: readonly Condition[],
  lines: readonly CartLine[],
  out: Set<string>,
  depth: number,
): void {
  if (depth > MAX_CONDITION_DEPTH) return;
  for (const condition of conditions) {
    if (condition.type === "group") {
      visitInventoryConditions(condition.conditions, lines, out, depth + 1);
    } else if (condition.type === "inventory_level") {
      for (const id of condition.variantIds ?? lines.map((line) => line.variantId)) out.add(id);
    }
  }
}

/**
 * Reads the catalog ids a ruleset can consult, walking rules in the evaluator's order (priority ascending, then
 * definition order) and the fallback last. `static_variants` ids are emitted without a catalog lookup, so they are
 * never hydrated and cannot crowd out the ids that are.
 */
export function catalogNeeds(ruleset: Ruleset, lines: readonly CartLine[]): CatalogNeeds {
  const inventory = new Set<string>();
  const variants = new Set<string>();
  const collections = new Set<string>();
  const products = new Set<string>();
  const ordered = ruleset.rules
    .map((rule, index) => ({ rule, index }))
    .toSorted((a, b) => (a.rule.priority ?? 0) - (b.rule.priority ?? 0) || a.index - b.index);
  const actions: RuleAction[] = [];
  for (const { rule } of ordered) {
    visitInventoryConditions(rule.conditions, lines, inventory, 0);
    actions.push(rule.action);
  }
  if (ruleset.fallbackAction) actions.push(ruleset.fallbackAction);
  const actionNeeds: ActionNeed[] = [];
  for (const action of actions) {
    if (action.type === "collection_filter") {
      collections.add(action.collectionId);
      actionNeeds.push({
        kind: "collection",
        id: action.collectionId,
        ...(action.limit === undefined ? {} : { limit: action.limit }),
      });
    } else if (action.type === "metafield_references") {
      const kind = action.referenceType === "product" ? "product" : "variant";
      for (const id of metafieldReferenceIds(action, lines)) {
        (kind === "product" ? products : variants).add(id);
        actionNeeds.push({ kind, id });
      }
    }
  }
  return {
    inventoryVariantIds: [...inventory],
    referencedVariantIds: [...variants],
    collectionIds: [...collections].slice(0, MAX_COLLECTIONS),
    productIds: [...products].slice(0, MAX_REFERENCED_PRODUCTS),
    actionNeeds,
  };
}

const isNonNegSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function sanitize(variant: CatalogVariant): CatalogCandidate | undefined {
  const { priceCents, inventoryQuantity, manualOrder, bestsellerRank } = variant;
  if (typeof priceCents !== "number" || !Number.isSafeInteger(priceCents) || priceCents < 0) {
    return undefined;
  }
  return {
    productId: variant.productId,
    variantId: variant.variantId,
    priceCents,
    collectionIds: (variant.collectionIds ?? []).filter((id) => typeof id === "string"),
    available: variant.available === true,
    // An unusable quantity is unknown, so `inventory_level` fails closed instead of the evaluator throwing.
    inventoryQuantity:
      typeof inventoryQuantity === "number" &&
      Number.isSafeInteger(inventoryQuantity) &&
      inventoryQuantity >= 0
        ? inventoryQuantity
        : null,
    ...(isNonNegSafeInt(manualOrder) ? { manualOrder } : {}),
    ...(isNonNegSafeInt(bestsellerRank) ? { bestsellerRank } : {}),
  };
}

async function settle(
  work: Promise<readonly CatalogVariant[]> | undefined,
): Promise<readonly CatalogVariant[]> {
  try {
    return (await work) ?? [];
  } catch {
    return [];
  }
}

/**
 * Resolves a ruleset's catalog needs from the host under one shared deadline. A source that fails or times out
 * contributes nothing, so the rules that depend on it fail closed. Inventory ids are Tier 1 and spend the
 * 200-variant budget first; whatever remains is filled in evaluator order (primary rules by priority, fallback
 * last), so a lower-priority rule can never displace a higher-priority one. With no budget left, no collection or
 * product query is dispatched at all.
 */
export async function hydrateCatalog(
  hostPort: ConvertHostPort,
  tenantId: string,
  needs: CatalogNeeds,
): Promise<readonly CatalogCandidate[]> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const inventoryIds = [...new Set(needs.inventoryVariantIds)].slice(0, MAX_HYDRATED_VARIANTS);
  const remainingBudget = MAX_HYDRATED_VARIANTS - inventoryIds.length;
  const actionNeeds = remainingBudget > 0 ? needs.actionNeeds : [];
  const referencedIds = [
    ...new Set(actionNeeds.flatMap((need) => (need.kind === "variant" ? [need.id] : []))),
  ];
  const collectionIds = [
    ...new Set(actionNeeds.flatMap((need) => (need.kind === "collection" ? [need.id] : []))),
  ].slice(0, MAX_COLLECTIONS);
  const productIds = [
    ...new Set(actionNeeds.flatMap((need) => (need.kind === "product" ? [need.id] : []))),
  ].slice(0, MAX_REFERENCED_PRODUCTS);
  const variantIds = [...new Set([...inventoryIds, ...referencedIds])].slice(
    0,
    MAX_HYDRATED_VARIANTS,
  );
  const [byVariant, byCollection, byProduct] = await Promise.all([
    variantIds.length === 0
      ? []
      : settle(hostPort.resolveCatalogVariants({ tenantId, variantIds, signal })),
    collectionIds.length === 0
      ? []
      : settle(
          hostPort.resolveCollectionVariants?.({
            tenantId,
            collectionIds,
            limitPerCollection: DEFAULT_COLLECTION_LIMIT,
            signal,
          }),
        ),
    productIds.length === 0
      ? []
      : settle(hostPort.resolveProductVariants?.({ tenantId, productIds, signal })),
  ]);

  // One entry per variant, with `collectionIds` unioned across every source that returned it.
  const merged = mergeCatalogVariants([...byVariant, ...byCollection, ...byProduct]);
  const variantById = new Map(merged.map((variant) => [variant.variantId, variant]));
  const ordered: CatalogVariant[] = [];
  const seen = new Set<string>();
  const take = (variant: CatalogVariant | undefined): void => {
    if (variant && ordered.length < MAX_HYDRATED_VARIANTS && !seen.has(variant.variantId)) {
      seen.add(variant.variantId);
      ordered.push(variant);
    }
  };
  for (const id of inventoryIds) take(variantById.get(id));
  for (const need of actionNeeds) {
    if (need.kind === "variant") {
      take(variantById.get(need.id));
    } else if (need.kind === "collection") {
      for (const variant of byCollection) {
        if (variant.collectionIds?.includes(need.id)) take(variantById.get(variant.variantId));
      }
    } else {
      for (const variant of byProduct) {
        if (variant.productId === need.id) take(variantById.get(variant.variantId));
      }
    }
  }
  return ordered.flatMap((variant) => {
    const candidate = sanitize(variant);
    return candidate ? [candidate] : [];
  });
}

/** Replaces shopper-supplied stock levels with the host's: a line carries one only when the host reported it. */
export function withHostInventory(
  lines: readonly CartLine[],
  catalog: readonly CatalogCandidate[],
): CartLine[] {
  const stock = new Map(catalog.map((item) => [item.variantId, item.inventoryQuantity]));
  return lines.map(({ inventoryQuantity: _shopperClaim, ...line }) => {
    const hostQuantity = stock.get(line.variantId);
    return hostQuantity === undefined ? line : { ...line, inventoryQuantity: hostQuantity };
  });
}
