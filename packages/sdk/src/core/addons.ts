import type { CartLine, LineAttribute } from "./cart.js";
import {
  resolveOfferAction,
  type AttributeBinding,
  type OfferActionOptions,
} from "./context-binding.js";
import { resolveAddonPriceCents, type AddonPricingConfig } from "./addon-pricing.js";
export * from "./addon-pricing.js";
export * from "./gift-options.js";
export interface AddonConfig extends AddonPricingConfig {
  productId?: string | undefined;
  attributeBinding?: AttributeBinding | undefined;
  actionOptions?: OfferActionOptions | undefined;
  variantId: string;
  customAttributes?: readonly LineAttribute[] | undefined;
  sellingPlanId?: string | undefined;
  requiredProductIds?: readonly string[] | undefined;
  requiredVariantIds?: readonly string[] | undefined;
  requiredTags?: readonly string[] | undefined;
  autoRemoveOrphan?: boolean | undefined;
}
type Line = Pick<CartLine, "variantId" | "lineId"> & Partial<CartLine>;
function anchorFilter(config: AddonConfig, allAddonVariantIds: readonly string[]) {
  const { variantId, requiredProductIds, requiredVariantIds, requiredTags } = config;
  const excluded = new Set([...allAddonVariantIds, variantId]);
  return (line: Line): line is CartLine =>
    line.quantity !== undefined &&
    line.quantity > 0 &&
    line.productId !== undefined &&
    line.unitPriceCents !== undefined &&
    !excluded.has(line.variantId) &&
    (!requiredProductIds || requiredProductIds.includes(line.productId)) &&
    (!requiredVariantIds || requiredVariantIds.includes(line.variantId)) &&
    (!requiredTags || !!line.tags?.some((tag) => requiredTags.includes(tag)));
}
function validateAddonConfig({ variantId, sellingPlanId }: AddonConfig) {
  if (!variantId.trim()) throw new RangeError("Expected a nonempty variantId");
  if (sellingPlanId !== undefined && !sellingPlanId.trim())
    throw new RangeError("Expected a nonempty sellingPlanId");
}

function inspectAddon(
  config: AddonConfig,
  cartLines: readonly Line[],
  allAddonVariantIds: readonly string[] = [],
) {
  validateAddonConfig(config);
  const { variantId, customAttributes = [], sellingPlanId } = config;
  const sources = cartLines.filter(anchorFilter(config, allAddonVariantIds));
  const action = resolveOfferAction(
    config,
    { lines: sources },
    { ...config.actionOptions, excludeInCart: false, quantity: 1 },
  );
  const match = action.kind === "direct_add" ? action.attributes : customAttributes;
  // Missing context must never turn a scoped removal into a variant-wide removal.
  const ambiguous =
    action.kind !== "direct_add" && config.attributeBinding?.mode === "inherit_from_cart";
  const lineIds = ambiguous
    ? []
    : cartLines
        .filter(
          (line) =>
            line.variantId === variantId &&
            (sellingPlanId === undefined || line.sellingPlanId === sellingPlanId) &&
            match.every(({ key, value }) =>
              line.attributes?.some((attr) => attr.key === key && attr.value === value),
            ),
        )
        .map((line) => line.lineId);
  return {
    action,
    anchored: sources.length > 0,
    state: { enabled: lineIds.length > 0, lineId: lineIds[0] ?? null, lineIds },
  };
}
export function resolveAddonState(config: AddonConfig, cartLines: readonly Line[]) {
  return inspectAddon(config, cartLines).state;
}
export function buildAddonToggleMutation(
  config: AddonConfig,
  cartLines: readonly Line[],
  allAddonVariantIds?: readonly string[],
) {
  const {
    action: result,
    state: { enabled, lineIds },
  } = inspectAddon(config, cartLines, allAddonVariantIds);
  if (enabled) return { action: "remove", lineIds } as const;

  if (result.kind === "hidden") return { action: "hidden", reason: result.reason } as const;
  if (result.kind === "launch_configurator")
    return { action: "launch_configurator", intent: result.intent } as const;
  return {
    action: "add",
    line: {
      merchandiseId: config.variantId,
      quantity: 1,
      attributes: result.attributes,
      ...(config.sellingPlanId !== undefined && { sellingPlanId: config.sellingPlanId }),
    },
  } as const;
}

export type AddonState = ReturnType<typeof resolveAddonState>;
export type AddonToggleMutation = ReturnType<typeof buildAddonToggleMutation>;

/** One regular active line must match at least one value in each configured list. */
export function isAddonEligible(
  config: AddonConfig,
  cartLines: readonly CartLine[],
  allAddonVariantIds: readonly string[] = [],
): boolean {
  validateAddonConfig(config);
  return cartLines.some(anchorFilter(config, allAddonVariantIds));
}

export function resolveAddonAvailability(
  config: AddonConfig,
  cartLines: readonly CartLine[],
  allAddonVariantIds?: readonly string[],
) {
  const { state, action, anchored } = inspectAddon(config, cartLines, allAddonVariantIds);
  const eligible = anchored && (state.enabled || action.kind !== "hidden");
  const orphanRemoval =
    state.enabled && !eligible && config.autoRemoveOrphan !== false
      ? ({ action: "remove", lineIds: state.lineIds } as const)
      : null;
  return {
    ...state,
    eligible,
    orphanRemoval,
    priceCents: resolveAddonPriceCents(config, cartLines),
  };
}

export function planOrphanAddonRemovals(
  addons: readonly AddonConfig[],
  cartLines: readonly CartLine[],
) {
  for (const addon of addons) validateAddonConfig(addon);
  const addonIds = addons.map((addon) => addon.variantId);
  const lineIds = new Set<string>();
  for (const addon of addons) {
    if (addon.autoRemoveOrphan === false) continue;
    const { orphanRemoval } = resolveAddonAvailability(addon, cartLines, addonIds);
    if (orphanRemoval) {
      for (const id of orphanRemoval.lineIds) lineIds.add(id);
    }
  }
  return lineIds.size ? { action: "remove" as const, lineIds: [...lineIds] } : null;
}
