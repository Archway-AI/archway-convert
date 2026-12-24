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

/** One `inventory_level` condition's variants, in rule order: its own ids, or `null` for every cart line. */
type InventoryStep = readonly string[] | null;

function visitInventoryConditions(
  conditions: readonly Condition[],
  out: InventoryStep[],
  depth: number,
): void {
  if (depth > MAX_CONDITION_DEPTH) return;
  for (const condition of conditions) {
    if (condition.type === "group") {
      visitInventoryConditions(condition.conditions, out, depth + 1);
    } else if (condition.type === "inventory_level") {
      out.push(condition.variantIds ?? null);
    }
  }
}

/** The cart-independent part of `catalogNeeds`: rules in evaluator order, reduced to what they read. */
interface CatalogPlan {
  readonly inventorySteps: readonly InventoryStep[];
  readonly actions: readonly RuleAction[];
  /** The whole answer, when no inventory condition reads cart lines and no action reads metafields. */
  readonly cartIndependent: CatalogNeeds | undefined;
}

const catalogPlans = new WeakMap<Ruleset, CatalogPlan>();

/** True only when every reachable object and array is frozen, so a plan derived from it can never go stale. */
function isDeeplyFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  seen.add(value);
  if (!Object.isFrozen(value)) return false;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    if (!isDeeplyFrozen(child, seen)) return false;
  }
  return true;
}

function buildCatalogPlan(ruleset: Ruleset): CatalogPlan {
  const ordered = ruleset.rules
    .map((rule, index) => ({ rule, index }))
    .toSorted((a, b) => (a.rule.priority ?? 0) - (b.rule.priority ?? 0) || a.index - b.index);
  const inventorySteps: InventoryStep[] = [];
  const actions: RuleAction[] = [];
  for (const { rule } of ordered) {
    visitInventoryConditions(rule.conditions, inventorySteps, 0);
    actions.push(rule.action);
  }
  if (ruleset.fallbackAction) actions.push(ruleset.fallbackAction);
  const plan = { inventorySteps, actions, cartIndependent: undefined };
  const readsCart =
    inventorySteps.includes(null) || actions.some((a) => a.type === "metafield_references");
  return readsCart ? plan : { ...plan, cartIndependent: Object.freeze(needsFor(plan, [])) };
}

/** Plans a deeply frozen ruleset (as the snapshot cache serves them) once; any other ruleset on every call. */
function catalogPlan(ruleset: Ruleset): CatalogPlan {
  const cached = catalogPlans.get(ruleset);
  if (cached) return cached;
  const plan = buildCatalogPlan(ruleset);
  if (isDeeplyFrozen(ruleset)) catalogPlans.set(ruleset, plan);
  return plan;
}

function needsFor(plan: CatalogPlan, lines: readonly CartLine[]): CatalogNeeds {
  const inventory = new Set<string>();
  const variants = new Set<string>();
  const collections = new Set<string>();
  const products = new Set<string>();
  for (const step of plan.inventorySteps) {
    for (const id of step ?? lines.map((line) => line.variantId)) inventory.add(id);
  }
  const actionNeeds: ActionNeed[] = [];
  for (const action of plan.actions) {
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

/**
 * Reads the catalog ids a ruleset can consult, walking rules in the evaluator's order (priority ascending, then
 * definition order) and the fallback last. `static_variants` ids are emitted without a catalog lookup, so they are
 * never hydrated and cannot crowd out the ids that are.
 */
export function catalogNeeds(ruleset: Ruleset, lines: readonly CartLine[]): CatalogNeeds {
  const plan = catalogPlan(ruleset);
  return plan.cartIndependent ?? needsFor(plan, lines);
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

export interface HydratedCatalog {
  readonly catalog: readonly CatalogCandidate[];
  readonly variantsById: ReadonlyMap<string, CatalogVariant>;
}

const POSITIVE_INT_RE = /^[1-9]\d{0,19}$/;

/** Canonical comparison key for Shopify GIDs and numeric IDs without mutating stored config or responses. */
export function canonicalShopifyId(
  kind: "ProductVariant" | "Product" | "Collection",
  id: string,
): string {
  return POSITIVE_INT_RE.test(id) ? `gid://shopify/${kind}/${id}` : id;
}

/**
 * Resolves a ruleset's catalog needs from the host under one shared deadline and retains the resolved host
 * `CatalogVariant` map so callers can enrich display metadata without re-fetching variants already loaded here.
 */
export async function hydrateCatalogDetailed(
  hostPort: ConvertHostPort,
  tenantId: string,
  needs: CatalogNeeds,
): Promise<HydratedCatalog> {
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  const inventoryIds = [...new Set(needs.inventoryVariantIds)].slice(0, MAX_HYDRATED_VARIANTS);
  const remainingBudget = MAX_HYDRATED_VARIANTS - inventoryIds.length;
  const actionNeeds = remainingBudget > 0 ? needs.actionNeeds : [];
  const referencedIds = [
    ...new Set(actionNeeds.flatMap((need) => (need.kind === "variant" ? [need.id] : []))),
  ];
  const collectionIds = [
    ...new Set(
      actionNeeds.flatMap((need) =>
        need.kind === "collection" ? [canonicalShopifyId("Collection", need.id)] : [],
      ),
    ),
  ].slice(0, MAX_COLLECTIONS);
  const productIds = [
    ...new Set(
      actionNeeds.flatMap((need) =>
        need.kind === "product" ? [canonicalShopifyId("Product", need.id)] : [],
      ),
    ),
  ].slice(0, MAX_REFERENCED_PRODUCTS);
  const variantIds = [
    ...new Set(
      [...inventoryIds, ...referencedIds].map((id) => canonicalShopifyId("ProductVariant", id)),
    ),
  ].slice(0, MAX_HYDRATED_VARIANTS);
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
  const variantById = new Map<string, CatalogVariant>();
  for (const variant of merged) {
    variantById.set(variant.variantId, variant);
    variantById.set(canonicalShopifyId("ProductVariant", variant.variantId), variant);
  }
  const lookupVariant = (id: string): CatalogVariant | undefined =>
    variantById.get(id) ?? variantById.get(canonicalShopifyId("ProductVariant", id));
  const ordered: CatalogVariant[] = [];
  const seen = new Set<string>();
  const take = (variant: CatalogVariant | undefined): void => {
    if (!variant || ordered.length >= MAX_HYDRATED_VARIANTS) return;
    const key = canonicalShopifyId("ProductVariant", variant.variantId);
    if (!seen.has(key)) {
      seen.add(key);
      ordered.push(variant);
    }
  };
  for (const id of inventoryIds) take(lookupVariant(id));
  for (const need of actionNeeds) {
    if (need.kind === "variant") {
      take(lookupVariant(need.id));
    } else if (need.kind === "collection") {
      const needKey = canonicalShopifyId("Collection", need.id);
      for (const variant of byCollection) {
        if (
          variant.collectionIds?.some((cid) => canonicalShopifyId("Collection", cid) === needKey)
        ) {
          take(lookupVariant(variant.variantId));
        }
      }
    } else {
      const needKey = canonicalShopifyId("Product", need.id);
      for (const variant of byProduct) {
        if (canonicalShopifyId("Product", variant.productId) === needKey) {
          take(lookupVariant(variant.variantId));
        }
      }
    }
  }
  const catalog = ordered.flatMap((variant) => {
    const candidate = sanitize(variant);
    return candidate ? [candidate] : [];
  });
  return { catalog, variantsById: variantById };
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
  return (await hydrateCatalogDetailed(hostPort, tenantId, needs)).catalog;
}

/** Replaces shopper-supplied stock levels with the host's: a line carries one only when the host reported it. */
export function withHostInventory(
  lines: readonly CartLine[],
  catalog: readonly CatalogCandidate[],
): CartLine[] {
  const stock = new Map<string, number | null | undefined>();
  for (const item of catalog) {
    stock.set(item.variantId, item.inventoryQuantity);
    stock.set(canonicalShopifyId("ProductVariant", item.variantId), item.inventoryQuantity);
  }
  return lines.map(({ inventoryQuantity: _shopperClaim, ...line }) => {
    const hostQuantity =
      stock.get(line.variantId) ?? stock.get(canonicalShopifyId("ProductVariant", line.variantId));
    return hostQuantity === undefined ? line : { ...line, inventoryQuantity: hostQuantity };
  });
}
