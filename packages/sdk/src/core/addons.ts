import type { CartLine, LineAttribute } from "./cart.js";
export interface AddonConfig {
  variantId: string;
  customAttributes?: readonly LineAttribute[] | undefined;
  sellingPlanId?: string | undefined;
  requiredProductIds?: readonly string[] | undefined;
  requiredVariantIds?: readonly string[] | undefined;
  requiredTags?: readonly string[] | undefined;
  autoRemoveOrphan?: boolean | undefined;
}
type Line = Pick<CartLine, "variantId" | "lineId" | "attributes" | "sellingPlanId">;
function validateAddonConfig({ variantId, sellingPlanId }: AddonConfig) {
  if (!variantId.trim()) throw new RangeError("Expected a nonempty variantId");
  if (sellingPlanId !== undefined && !sellingPlanId.trim())
    throw new RangeError("Expected a nonempty sellingPlanId");
}

export function resolveAddonState(config: AddonConfig, cartLines: readonly Line[]) {
  validateAddonConfig(config);
  const { variantId, customAttributes = [], sellingPlanId } = config;
  const lineIds = cartLines
    .filter(
      (line) =>
        line.variantId === variantId &&
        (sellingPlanId === undefined || line.sellingPlanId === sellingPlanId) &&
        customAttributes.every(({ key, value }) =>
          line.attributes?.some((attr) => attr.key === key && attr.value === value),
        ),
    )
    .map((line) => line.lineId);
  return { enabled: lineIds.length > 0, lineId: lineIds[0] ?? null, lineIds };
}
export function buildAddonToggleMutation(config: AddonConfig, cartLines: readonly Line[]) {
  const { enabled, lineIds } = resolveAddonState(config, cartLines);
  return enabled
    ? ({ action: "remove", lineIds } as const)
    : ({
        action: "add",
        line: {
          merchandiseId: config.variantId,
          quantity: 1,
          attributes: config.customAttributes?.slice() ?? [],
          ...(config.sellingPlanId !== undefined ? { sellingPlanId: config.sellingPlanId } : {}),
        },
      } as const);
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
  const { variantId, requiredProductIds, requiredVariantIds, requiredTags } = config;
  const addonIds = new Set(allAddonVariantIds);
  addonIds.add(variantId);
  return cartLines.some(
    (line) =>
      line.quantity > 0 &&
      !addonIds.has(line.variantId) &&
      (!requiredProductIds || requiredProductIds.includes(line.productId)) &&
      (!requiredVariantIds || requiredVariantIds.includes(line.variantId)) &&
      (!requiredTags || line.tags?.some((tag) => requiredTags.includes(tag))),
  );
}

export function resolveAddonAvailability(
  config: AddonConfig,
  cartLines: readonly CartLine[],
  allAddonVariantIds?: readonly string[],
) {
  const state = resolveAddonState(config, cartLines);
  const eligible = isAddonEligible(config, cartLines, allAddonVariantIds);
  const orphanRemoval =
    state.enabled && !eligible && config.autoRemoveOrphan !== false
      ? ({ action: "remove", lineIds: state.lineIds } as const)
      : null;
  return { ...state, eligible, orphanRemoval };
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
