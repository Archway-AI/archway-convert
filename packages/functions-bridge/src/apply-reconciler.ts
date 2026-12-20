import type { ConvertProfile } from "@archwayai/convert-config";
import {
  compileCartTransformManifest,
  type CartTransformManifest,
  type CartTransformRule,
} from "./cart-transform.ts";
import { compileDiscountRulesToFunctionManifest, profileDiscountRules } from "./manifest.ts";
import {
  planShopifyDiscountSync,
  type ShopifyDiscountConfig,
  type ShopifyDiscountNode,
} from "./reconcile.ts";

export const DISCOUNT_WRITE_SCOPE = "write_discounts";
export const CART_TRANSFORM_WRITE_SCOPE = "write_cart_transforms";

/** Thrown before any write when the host grant lacks a scope the reconcile needs. */
export class MissingHostScopesError extends Error {
  readonly missingScopes: readonly string[];
  constructor(missingScopes: readonly string[]) {
    super(`Host grant is missing required scopes: ${missingScopes.join(", ")}`);
    this.name = "MissingHostScopesError";
    this.missingScopes = missingScopes;
  }
}

/** A cart transform the app manages on the host. */
export interface HostCartTransformNode {
  readonly id: string;
  /** The `digest` of the manifest the node was last written with. */
  readonly configDigest: string;
}

/**
 * The Admin operations a reconcile needs, for Shopify or Archway Commerce. `list*` return only nodes this app manages
 * and every one of them (including expired discounts), so removed offers are found and expired.
 */
export interface HostFunctionAdminPort {
  grantedScopes(): Promise<readonly string[]>;
  listDiscounts(): Promise<readonly ShopifyDiscountNode[]>;
  createDiscount(config: ShopifyDiscountConfig): Promise<void>;
  updateDiscount(config: ShopifyDiscountConfig & { readonly id: string }): Promise<void>;
  /** Ends the discount now. It must not stay live. */
  expireDiscount(node: ShopifyDiscountNode): Promise<void>;
  listCartTransforms(): Promise<readonly HostCartTransformNode[]>;
  createCartTransform(manifest: CartTransformManifest): Promise<void>;
  updateCartTransform(id: string, manifest: CartTransformManifest): Promise<void>;
  deleteCartTransform(id: string): Promise<void>;
}

/** Discounts are listed by rule key. Cart transforms by manifest digest (created, updated, unchanged) or node id (deleted). */
export interface FunctionReconcileSummary {
  readonly dryRun: boolean;
  readonly discounts: {
    readonly created: readonly string[];
    readonly updated: readonly string[];
    readonly expired: readonly string[];
    readonly unchanged: readonly string[];
  };
  readonly cartTransforms: {
    readonly created: readonly string[];
    readonly updated: readonly string[];
    readonly deleted: readonly string[];
    readonly unchanged: readonly string[];
  };
}

export interface ReconcileProfileFunctionsInput {
  readonly profile: Pick<ConvertProfile, "blocks">;
  readonly hostPort: HostFunctionAdminPort;
  readonly dryRun?: boolean | undefined;
  /** The currency of minor-unit bundle amounts when no transform block names one. */
  readonly currencyCode?: string | undefined;
}

/**
 * One Cart Transform serves every enabled bundle block, so their currencies must agree. Throws before any write on a
 * conflict, or when minor-unit amounts have no currency at all.
 */
function desiredCartTransformManifest(
  blocks: ConvertProfile["blocks"],
  currencyCode: string | undefined,
): CartTransformManifest | undefined {
  const rules: CartTransformRule[] = [];
  const currencies = new Set(currencyCode === undefined ? [] : [currencyCode]);
  for (const block of blocks) {
    // Keep this condition identical to the profile schema's, so a profile that validates also reconciles.
    if (
      block.enabled &&
      "cartTransformBundles" in block &&
      block.cartTransformBundles &&
      block.cartTransformBundles.length > 0
    ) {
      rules.push(...block.cartTransformBundles);
      if (block.currencyCode !== undefined) currencies.add(block.currencyCode);
    }
  }
  if (rules.length === 0) return undefined;
  if (currencies.size > 1) {
    throw new Error(
      `Cart transform blocks name conflicting currencies: ${[...currencies].toSorted().join(", ")}`,
    );
  }
  const [currency] = currencies;
  return compileCartTransformManifest({
    rules,
    ...(currency === undefined ? {} : { currencyCode: currency }),
  });
}

const byId = (a: HostCartTransformNode, b: HostCartTransformNode): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Plans, and unless `dryRun`, executes the live host function changes for a profile: discounts and cart transforms
 * the profile no longer has are expired or deleted in the same pass that creates and updates the ones it has, so no
 * removed offer stays live. Scopes are checked and every plan is computed before the first write.
 */
export async function reconcileProfileFunctions(
  input: ReconcileProfileFunctionsInput,
): Promise<FunctionReconcileSummary> {
  const { hostPort } = input;
  const dryRun = input.dryRun ?? false;

  const discountRules = profileDiscountRules(input.profile.blocks);
  const discountManifests =
    discountRules.length === 0
      ? []
      : [compileDiscountRulesToFunctionManifest(discountRules, "shopify_function")];
  const desiredTransform = desiredCartTransformManifest(input.profile.blocks, input.currencyCode);

  const granted = new Set(await hostPort.grantedScopes());
  const [existingDiscounts, existingTransforms] = await Promise.all([
    hostPort.listDiscounts(),
    hostPort.listCartTransforms(),
  ]);

  const missing: string[] = [];
  if (
    (discountManifests.length > 0 || existingDiscounts.length > 0) &&
    !granted.has(DISCOUNT_WRITE_SCOPE)
  ) {
    missing.push(DISCOUNT_WRITE_SCOPE);
  }
  if (
    (desiredTransform !== undefined || existingTransforms.length > 0) &&
    !granted.has(CART_TRANSFORM_WRITE_SCOPE)
  ) {
    missing.push(CART_TRANSFORM_WRITE_SCOPE);
  }
  if (missing.length > 0) throw new MissingHostScopesError(missing);

  const discountPlan = planShopifyDiscountSync(discountManifests, existingDiscounts);

  const sortedTransforms = [...existingTransforms].toSorted(byId);
  const keeper = desiredTransform
    ? (sortedTransforms.find((node) => node.configDigest === desiredTransform.digest) ??
      sortedTransforms[0])
    : undefined;
  const transformDeletes = sortedTransforms.filter((node) => node !== keeper);

  const summary: FunctionReconcileSummary = {
    dryRun,
    discounts: {
      created: discountPlan.create.map((c) => c.key),
      updated: discountPlan.update.map((c) => c.key),
      expired: discountPlan.expire.map((n) => n.key),
      unchanged: discountPlan.unchanged.map((n) => n.key).toSorted(),
    },
    cartTransforms: {
      created: desiredTransform && !keeper ? [desiredTransform.digest] : [],
      updated:
        desiredTransform && keeper && keeper.configDigest !== desiredTransform.digest
          ? [desiredTransform.digest]
          : [],
      deleted: transformDeletes.map((n) => n.id),
      unchanged:
        desiredTransform && keeper && keeper.configDigest === desiredTransform.digest
          ? [desiredTransform.digest]
          : [],
    },
  };
  if (dryRun) return summary;

  await expireRemovedHostFunctions(hostPort, discountPlan.expire, transformDeletes);
  await upsertDesiredHostFunctions(hostPort, discountPlan, desiredTransform, keeper);
  return summary;
}

async function expireRemovedHostFunctions(
  hostPort: HostFunctionAdminPort,
  expiredDiscounts: readonly ShopifyDiscountNode[],
  deletedTransforms: readonly HostCartTransformNode[],
): Promise<void> {
  for (const node of expiredDiscounts) await hostPort.expireDiscount(node);
  for (const node of deletedTransforms) await hostPort.deleteCartTransform(node.id);
}

async function upsertDesiredHostFunctions(
  hostPort: HostFunctionAdminPort,
  discountPlan: ReturnType<typeof planShopifyDiscountSync>,
  desiredTransform: ReturnType<typeof desiredCartTransformManifest>,
  keeper: HostCartTransformNode | undefined,
): Promise<void> {
  for (const config of discountPlan.update) await hostPort.updateDiscount(config);
  for (const config of discountPlan.create) await hostPort.createDiscount(config);
  if (desiredTransform) {
    if (!keeper) await hostPort.createCartTransform(desiredTransform);
    else if (keeper.configDigest !== desiredTransform.digest) {
      await hostPort.updateCartTransform(keeper.id, desiredTransform);
    }
  }
}
