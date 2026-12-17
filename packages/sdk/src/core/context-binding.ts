import type { Cart, CartLine, LineAttribute } from "./cart.js";

export type CartAttribute = LineAttribute;
export interface ExperimentTag {
  experimentId: string;
  variantKey: string;
}
export interface FlowRoute {
  configuratorFlowKey: string;
  presetKey?: string | undefined;
  entryRoute?: string | undefined;
  returnToCart?: boolean | undefined;
}
export interface FlowBinding {
  experimentId: string;
  variants: Readonly<Record<string, FlowRoute>>;
}
export function resolveFlowBinding(
  binding: FlowBinding,
  assignment:
    (ExperimentTag & { assigned?: boolean; isHoldout?: boolean }) | { assigned: false } | null,
) {
  if (
    !assignment ||
    assignment.assigned === false ||
    assignment.isHoldout ||
    assignment.experimentId !== binding.experimentId ||
    !Object.hasOwn(binding.variants, assignment.variantKey)
  )
    return null;
  return binding.variants[assignment.variantKey] ?? null;
}
export type AttributeBinding =
  | { mode: "static"; attributes: readonly CartAttribute[] }
  | {
      mode: "inherit_from_cart";
      requiredKeys: readonly string[];
      optionalKeys?: readonly string[];
      sourceStrategy?: "trigger_line" | "primary_line" | "any_matching_line";
      sourceProductIds?: readonly string[];
      sourceTags?: readonly string[];
      keyRemap?: Readonly<Record<string, string>>;
      staticAttributes?: readonly CartAttribute[];
      missingPolicy?: "hide" | "launch_configurator" | "fallback_static";
      configuratorFlowKey?: string;
      presetKey?: string;
    }
  | {
      mode: "requires_configuration";
      configuratorFlowKey: string;
      presetKey?: string | undefined;
      prefillAttributes?: readonly CartAttribute[];
    };

export interface BoundOffer {
  variantId: string;
  productId?: string | undefined;
  attributeBinding?: AttributeBinding | undefined;
  customAttributes?: readonly CartAttribute[] | undefined;
}
export interface OfferActionOptions {
  quantity?: number | undefined;
  bundleKey?: string | undefined;
  triggerLineId?: string | undefined;
  primaryLineId?: string | undefined;
  excludeInCart?: boolean | undefined;
  experiment?: ExperimentTag | undefined;
  returnContext?: string | undefined;
}
export interface ConfiguratorLaunchIntent {
  configuratorFlowKey: string;
  presetKey?: string;
  variantId: string;
  productId?: string;
  sourceLineId?: string;
  prefillAttributes: CartAttribute[];
  returnContext: string;
  experiment?: ExperimentTag;
  quantity: number;
  bundleKey?: string;
}
export type OfferAction =
  | { kind: "direct_add"; variantId: string; quantity: number; attributes: CartAttribute[] }
  | { kind: "launch_configurator"; intent: ConfiguratorLaunchIntent }
  | { kind: "hidden"; reason: "missing_required_attributes" | "already_in_cart" };

function lineAttributes(line: CartLine): Map<string, string> {
  const map = new Map<string, string>();
  for (const attr of line.attributes ?? []) map.set(attr.key, attr.value);
  return map;
}

export function resolveOfferAction(
  offer: BoundOffer,
  cart: Pick<Cart, "lines">,
  options: OfferActionOptions = {},
): OfferAction {
  const { variantId, productId, attributeBinding: binding } = offer;
  const { quantity = 1, experiment, bundleKey, returnContext = "cart" } = options;
  if (!variantId.trim() || !Number.isSafeInteger(quantity) || quantity < 1)
    throw new RangeError("Invalid offer variant or quantity");
  const active = cart.lines.filter((line) => line.quantity > 0);
  if (options.excludeInCart !== false && active.some((line) => line.variantId === variantId))
    return { kind: "hidden", reason: "already_in_cart" };
  const values = new Map(offer.customAttributes?.map(({ key, value }) => [key, value]));
  function merge(attributes: readonly CartAttribute[] = []) {
    for (const { key, value } of attributes) values.set(key, value);
  }
  const attributes = () => Array.from(values, ([key, value]) => ({ key, value }));
  const direct = (): OfferAction => ({
    kind: "direct_add",
    variantId,
    quantity,
    attributes: attributes(),
  });
  const missing: OfferAction = { kind: "hidden", reason: "missing_required_attributes" };
  if (!binding) return direct();
  if (binding.mode === "static") {
    merge(binding.attributes);
    return direct();
  }
  function launch(
    flow: string | undefined,
    presetKey?: string,
    sourceLineId?: string,
  ): OfferAction {
    if (!flow?.trim()) return missing;
    return {
      kind: "launch_configurator",
      intent: {
        configuratorFlowKey: flow,
        variantId,
        quantity,
        returnContext,
        prefillAttributes: attributes(),
        ...(productId && { productId }),
        ...(sourceLineId && { sourceLineId }),
        ...(presetKey && { presetKey }),
        ...(experiment && { experiment }),
        ...(bundleKey && { bundleKey }),
      },
    };
  }
  if (binding.mode === "requires_configuration") {
    merge(binding.prefillAttributes);
    return launch(
      binding.configuratorFlowKey,
      binding.presetKey,
      active.find((line) => line.lineId === options.triggerLineId)?.lineId,
    );
  }
  if (binding.mode !== "inherit_from_cart") return missing;
  merge(binding.staticAttributes);
  const {
    requiredKeys,
    optionalKeys = [],
    sourceProductIds,
    sourceTags,
    keyRemap,
    sourceStrategy,
  } = binding;
  // Fail closed when requiredKeys is empty or contains blank keys so personalized SKUs never add naked.
  if (requiredKeys.length === 0 || requiredKeys.some((key) => !key.trim())) return missing;
  const candidates = active
    .filter(
      (line) =>
        (sourceStrategy !== "trigger_line" || line.lineId === options.triggerLineId) &&
        (sourceStrategy !== "primary_line" ||
          line.lineId === (options.primaryLineId ?? active[0]?.lineId)) &&
        (!sourceProductIds || sourceProductIds.includes(line.productId)) &&
        (!sourceTags || line.tags?.some((tag) => sourceTags.includes(tag))),
    )
    .map((line) => ({ line, attrs: lineAttributes(line) }));
  const complete = candidates.find(({ attrs }) =>
    requiredKeys.every((key) => Boolean(attrs.get(key)?.trim())),
  );
  if (!complete) {
    if (
      binding.missingPolicy === "fallback_static" &&
      binding.staticAttributes?.some(({ key }) => key.trim() && values.get(key)?.trim())
    )
      return direct();
    if (binding.missingPolicy !== "launch_configurator") return missing;
  }
  const source = complete ?? candidates[0];
  const targets = new Set<string>();
  for (const key of new Set([...requiredKeys, ...optionalKeys])) {
    const value = source?.attrs.get(key);
    if (!value?.trim()) continue;
    const target = keyRemap && Object.hasOwn(keyRemap, key) ? keyRemap[key] : key;
    if (!target?.trim() || targets.has(target)) return missing;
    targets.add(target);
    values.set(target, value);
  }
  return complete
    ? direct()
    : launch(binding.configuratorFlowKey, binding.presetKey, source?.line.lineId);
}
