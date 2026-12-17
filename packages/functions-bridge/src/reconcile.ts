import {
  compileDiscountRulesToFunctionManifest,
  parseFunctionManifest,
  type CompiledDiscountRule,
  type FunctionManifest,
} from "./manifest.ts";

type CombinationSettings = NonNullable<CompiledDiscountRule["combinesWith"]>;

export interface ShopifyDiscountNode {
  readonly id: string;
  readonly key: string;
  readonly configDigest: string;
  readonly status: "ACTIVE" | "SCHEDULED" | "EXPIRED";
  readonly combinesWith: CombinationSettings;
}

function combinations(settings: CombinationSettings = {}) {
  return {
    orderDiscounts: settings.orderDiscounts ?? false,
    productDiscounts: settings.productDiscounts ?? false,
    shippingDiscounts: settings.shippingDiscounts ?? false,
  };
}

export interface ShopifyDiscountConfig {
  key: string;
  manifest: FunctionManifest;
  configDigest: string;
  combinesWith: ReturnType<typeof combinations>;
}

export interface ShopifyDiscountSyncPlan {
  create: ShopifyDiscountConfig[];
  update: (ShopifyDiscountConfig & { id: string })[];
  expire: ShopifyDiscountNode[];
  unchanged: ShopifyDiscountNode[];
}

function matches(node: ShopifyDiscountNode, desired: ShopifyDiscountConfig) {
  const current = combinations(node.combinesWith);
  return (
    node.status === "ACTIVE" &&
    node.configDigest === desired.configDigest &&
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
  if (new Set(existingNodes.map((node) => node.id)).size !== existingNodes.length)
    throw new Error("Duplicate discount node ID");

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
      const config = {
        key,
        manifest,
        configDigest: manifest.digest,
        combinesWith: combinations(rule.combinesWith),
      };
      // Prefer an exact match, then an active node, before reactivating an older node.
      keeper =
        nodes.find((node) => matches(node, config)) ??
        nodes.find((node) => node.status === "ACTIVE") ??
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
