import {
  compileDiscountRulesToFunctionManifest,
  parseFunctionManifest,
  type CompiledDiscountRule,
  type FunctionManifest,
} from "./manifest.ts";

type CombinationSettings = NonNullable<CompiledDiscountRule["combinesWith"]>;
export type ShopifyDiscountClass = "PRODUCT" | "ORDER" | "SHIPPING";

export interface ShopifyDiscountNode {
  readonly id: string;
  readonly key: string;
  readonly configDigest: string;
  readonly status: "ACTIVE" | "SCHEDULED" | "EXPIRED";
  readonly combinesWith: CombinationSettings;
  readonly discountClasses?: readonly ShopifyDiscountClass[] | undefined;
}

function combinations(settings: CombinationSettings = {}) {
  return {
    orderDiscounts: settings.orderDiscounts ?? false,
    productDiscounts: settings.productDiscounts ?? false,
    shippingDiscounts: settings.shippingDiscounts ?? false,
  };
}

/** Computes the exact Shopify 2026-10 DiscountClass array that the function will emit for a rule. */
export function effectiveShopifyDiscountClasses(
  rule: CompiledDiscountRule,
): ShopifyDiscountClass[] {
  if (rule.type === "free_shipping") return ["SHIPPING"];
  if (rule.type === "quantity_break") return ["PRODUCT"];
  if (
    rule.type === "tiered_spend" &&
    rule.discountClass === "order" &&
    !rule.excludedTag &&
    !rule.excludedTags?.length &&
    !rule.excludedVariantIds?.length
  ) {
    return ["ORDER"];
  }
  return ["PRODUCT"];
}

export interface ShopifyDiscountConfig {
  key: string;
  manifest: FunctionManifest;
  configDigest: string;
  combinesWith: ReturnType<typeof combinations>;
  discountClasses: ShopifyDiscountClass[];
}

export interface ShopifyDiscountSyncPlan {
  create: ShopifyDiscountConfig[];
  update: (ShopifyDiscountConfig & { id: string })[];
  expire: ShopifyDiscountNode[];
  unchanged: ShopifyDiscountNode[];
}

function sameClasses(
  actual: readonly ShopifyDiscountClass[] | undefined,
  expected: readonly ShopifyDiscountClass[],
) {
  if (actual === undefined) return true;
  const a = [...new Set(actual)].toSorted();
  const b = [...new Set(expected)].toSorted();
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function matches(node: ShopifyDiscountNode, desired: ShopifyDiscountConfig) {
  const current = combinations(node.combinesWith);
  return (
    node.status === "ACTIVE" &&
    node.configDigest === desired.configDigest &&
    sameClasses(node.discountClasses, desired.discountClasses) &&
    current.orderDiscounts === desired.combinesWith.orderDiscounts &&
    current.productDiscounts === desired.combinesWith.productDiscounts &&
    current.shippingDiscounts === desired.combinesWith.shippingDiscounts
  );
}

/**
 * Plan one active automatic discount per enabled key. Supply the complete set of managed
 * nodes for this shop. Invalid or conflicting manifests abort the entire plan before I/O.
 */
export function planShopifyDiscountSync(
  desiredManifests: readonly FunctionManifest[],
  existingNodes: readonly ShopifyDiscountNode[],
): ShopifyDiscountSyncPlan {
  const desired = new Map<string, CompiledDiscountRule>();
  for (const input of desiredManifests) {
    const manifest = parseFunctionManifest(input);
    if (manifest.target !== "shopify_function") throw new Error("Invalid Shopify target");
    for (const rule of manifest.rules) {
      if (desired.has(rule.key)) throw new Error("Duplicate discount key");
      desired.set(rule.key, rule);
    }
  }
  const seenIds = new Set<string>();
  for (const node of existingNodes) {
    if (!node.id.trim()) throw new RangeError("Discount node ID must be nonempty");
    if (!node.key.trim()) throw new RangeError("Discount node key must be nonempty");
    if (seenIds.has(node.id)) throw new Error("Duplicate discount node ID");
    seenIds.add(node.id);
  }

  const existing = new Map<string, ShopifyDiscountNode[]>();
  for (const node of existingNodes) {
    const group = existing.get(node.key);
    if (group) group.push(node);
    else existing.set(node.key, [node]);
  }
  const plan: ShopifyDiscountSyncPlan = { create: [], update: [], expire: [], unchanged: [] };
  const keys = new Set([...desired.keys(), ...existing.keys()]);
  for (const key of [...keys].toSorted()) {
    const rule = desired.get(key);
    const nodes = (existing.get(key) ?? []).toSorted((a, b) => (a.id < b.id ? -1 : 1));
    let keeper: ShopifyDiscountNode | undefined;
    if (rule && rule.enabled !== false) {
      const manifest = compileDiscountRulesToFunctionManifest([rule], "shopify_function");
      const config: ShopifyDiscountConfig = {
        key,
        manifest,
        configDigest: manifest.digest,
        combinesWith: combinations(rule.combinesWith),
        discountClasses: effectiveShopifyDiscountClasses(rule),
      };
      // Prefer an exact match, then ACTIVE, then SCHEDULED, before reactivating an EXPIRED node.
      keeper =
        nodes.find((node) => matches(node, config)) ??
        nodes.find((node) => node.status === "ACTIVE") ??
        nodes.find((node) => node.status === "SCHEDULED") ??
        nodes[0];
      if (!keeper) plan.create.push(config);
      else if (matches(keeper, config)) plan.unchanged.push(keeper);
      else plan.update.push({ ...config, id: keeper.id });
    }
    for (const node of nodes) {
      if (node === keeper) continue;
      if (node.status === "EXPIRED") plan.unchanged.push(node);
      else plan.expire.push(node);
    }
  }
  return plan;
}
