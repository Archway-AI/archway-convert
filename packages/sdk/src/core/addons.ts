import type { CartLine, LineAttribute } from "./cart.js";
export interface AddonConfig {
  variantId: string;
  customAttributes?: readonly LineAttribute[] | undefined;
  sellingPlanId?: string | undefined;
}
type Line = Pick<CartLine, "variantId" | "lineId" | "attributes" | "sellingPlanId">;
export function resolveAddonState(
  { variantId, customAttributes = [], sellingPlanId }: AddonConfig,
  cartLines: readonly Line[],
) {
  if (!variantId.trim()) throw new RangeError("Expected a nonempty variantId");
  if (sellingPlanId !== undefined && !sellingPlanId.trim())
    throw new RangeError("Expected a nonempty sellingPlanId");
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
