import { evaluateRuleset } from "@archwayai/convert-rules-engine/evaluator";
import type {
  AttributeBinding as RuleAttributeBinding,
  EvaluationContext,
  RankedCandidate,
  Ruleset,
} from "@archwayai/convert-rules-engine/types";
import {
  resolveOfferAction,
  type AttributeBinding,
  type OfferActionOptions,
} from "./context-binding.js";
import type { Cart, CartLineInput } from "./cart.js";

export interface CatalogMetadata {
  readonly title?: string | undefined;
  readonly imageUrl?: string | undefined;
  readonly priceCents?: number | undefined;
  readonly url?: string | undefined;
}

export interface CrossSellOffer extends Omit<RankedCandidate, "attributeBinding"> {
  readonly productId?: string | undefined;
  readonly attributeBinding?: AttributeBinding | undefined;
  readonly metadata?: CatalogMetadata | undefined;
}

function isSdkAttributeBinding(
  value: AttributeBinding | RuleAttributeBinding,
): value is AttributeBinding {
  if (value.mode === "static") return "attributes" in value && Array.isArray(value.attributes);
  if (value.mode === "inherit_from_cart") {
    return (
      Array.isArray(value.requiredKeys) &&
      value.missingPolicy !== "configure" &&
      value.missingPolicy !== "error"
    );
  }
  return typeof value.configuratorFlowKey === "string";
}

function adaptAttributeBinding(
  binding: AttributeBinding | RuleAttributeBinding | undefined,
): AttributeBinding | undefined {
  if (!binding) return undefined;
  if (isSdkAttributeBinding(binding)) return binding;
  if (binding.mode === "static") return { mode: "static", attributes: [] };
  if (binding.mode === "requires_configuration") {
    if (!binding.configuratorFlowKey) return undefined;
    return {
      mode: "requires_configuration",
      configuratorFlowKey: binding.configuratorFlowKey,
      ...(binding.presetKey !== undefined ? { presetKey: binding.presetKey } : {}),
    };
  }
  const missingPolicy =
    binding.missingPolicy === "configure"
      ? "launch_configurator"
      : binding.missingPolicy === "error"
        ? "hide"
        : binding.missingPolicy;
  return {
    mode: "inherit_from_cart",
    requiredKeys: binding.requiredKeys ?? [],
    ...(binding.optionalKeys !== undefined ? { optionalKeys: binding.optionalKeys } : {}),
    ...(binding.sourceStrategy !== undefined ? { sourceStrategy: binding.sourceStrategy } : {}),
    ...(missingPolicy !== undefined ? { missingPolicy } : {}),
    ...(binding.configuratorFlowKey !== undefined
      ? { configuratorFlowKey: binding.configuratorFlowKey }
      : {}),
    ...(binding.presetKey !== undefined ? { presetKey: binding.presetKey } : {}),
  };
}

export type CrossSellInput<Local = { context: EvaluationContext }> = (
  | ({ readonly ruleset: Ruleset; readonly candidates?: undefined } & Local)
  | {
      readonly candidates: readonly (CrossSellOffer | RankedCandidate)[];
      readonly ruleset?: undefined;
      readonly context?: undefined;
    }
) & {
  readonly cart?: Pick<Cart, "lines"> | undefined;
  readonly actionOptions?: OfferActionOptions | undefined;
  readonly attributeBindings?: Readonly<Record<string, AttributeBinding>> | undefined;
  readonly excludeVariantIds?: readonly string[] | undefined;
  readonly excludeInCart?: boolean | undefined;
  readonly maxItems?: number | undefined;
  readonly catalogMetadata?: Readonly<Record<string, CatalogMetadata>> | undefined;
};

export function resolveCrossSellOffers(input: CrossSellInput): CrossSellOffer[] {
  const candidates = input.candidates ?? evaluateRuleset(input.ruleset, input.context).candidates;
  const limit = input.maxItems ?? candidates.length;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid maxItems");
  const cart = input.context?.cart ?? input.cart;
  const cartVariantIds =
    input.excludeInCart === false || cart === undefined
      ? []
      : cart.lines.filter((line) => line.quantity > 0).map((line) => line.variantId);
  const seen = new Set([...(input.excludeVariantIds ?? []), ...cartVariantIds]);
  const offers: CrossSellOffer[] = [];
  for (const candidate of candidates) {
    if (offers.length === limit) break;
    if (seen.has(candidate.variantId)) continue;
    seen.add(candidate.variantId);
    const metadata =
      input.catalogMetadata && Object.hasOwn(input.catalogMetadata, candidate.variantId)
        ? input.catalogMetadata[candidate.variantId]
        : undefined;
    const binding =
      input.attributeBindings && Object.hasOwn(input.attributeBindings, candidate.variantId)
        ? input.attributeBindings[candidate.variantId]
        : adaptAttributeBinding(candidate.attributeBinding);
    const { attributeBinding: _rawBinding, ...restCandidate } = candidate;
    const offer: CrossSellOffer = {
      ...restCandidate,
      ...(metadata && { metadata }),
      ...(binding && { attributeBinding: binding }),
    };
    if (
      cart &&
      resolveOfferAction(offer, cart, { ...input.actionOptions, excludeInCart: false }).kind ===
        "hidden"
    )
      continue;
    offers.push(offer);
  }
  return offers;
}

export function buildCrossSellLine(
  offer: CrossSellOffer,
  quantity = 1,
  sellingPlanId?: string,
  cart: Pick<Cart, "lines"> = { lines: [] },
  options: OfferActionOptions = {},
): CartLineInput {
  if (sellingPlanId !== undefined && !sellingPlanId.trim())
    throw new RangeError("Invalid sellingPlanId");
  const action = resolveOfferAction(offer, cart, { ...options, quantity });
  if (action.kind !== "direct_add") throw new RangeError("Offer cannot be added directly");
  return {
    merchandiseId: offer.variantId,
    quantity,
    attributes: action.attributes,
    ...(sellingPlanId !== undefined ? { sellingPlanId } : {}),
  };
}

export interface ConvertApiOptions {
  readonly baseUrl: string;
  readonly tenantId: string;
  readonly headers?: Record<string, string> | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface OffersRequest {
  readonly headers?: Record<string, string> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly rulesetId: string;
  readonly context: EvaluationContext;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCandidate(value: unknown): value is RankedCandidate {
  return (
    isRecord(value) &&
    typeof value.variantId === "string" &&
    value.variantId.trim().length > 0 &&
    typeof value.sourceRuleId === "string" &&
    Number.isFinite(value.score) &&
    (value.actionType === "static_variants" ||
      value.actionType === "collection_filter" ||
      value.actionType === "copurchase" ||
      value.actionType === "variant_upgrade") &&
    (value.badge === undefined || typeof value.badge === "string") &&
    (value.discountPercent === undefined ||
      (typeof value.discountPercent === "number" &&
        value.discountPercent >= 0 &&
        value.discountPercent <= 100)) &&
    (value.priceDeltaCents === undefined || Number.isSafeInteger(value.priceDeltaCents)) &&
    (value.upgradeFromVariantId === undefined || typeof value.upgradeFromVariantId === "string") &&
    Array.isArray(value.customAttributes) &&
    value.customAttributes.every(
      (attr: unknown) =>
        isRecord(attr) && typeof attr.key === "string" && typeof attr.value === "string",
    )
  );
}

function normalizeCandidate(value: unknown): RankedCandidate[] {
  if (!isRecord(value)) return [];
  const candidate = { ...value };
  for (const key of ["badge", "discountPercent", "priceDeltaCents", "upgradeFromVariantId"]) {
    if (candidate[key] === null) delete candidate[key];
  }
  return isCandidate(candidate) ? [candidate] : [];
}

export interface ConvertApiClient {
  fetchOffers(request: OffersRequest, signal?: AbortSignal | undefined): Promise<RankedCandidate[]>;
}

export function createConvertApiClient(options: ConvertApiOptions): ConvertApiClient {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, "");
  const tenantId = options.tenantId.trim();
  if (!baseUrl || !tenantId) throw new RangeError("baseUrl and tenantId are required");
  const timeout = options.timeoutMs ?? 2000;
  const timeoutMs = Number.isFinite(timeout) ? Math.min(10000, Math.max(1, timeout)) : 2000;

  async function load(
    { rulesetId, context, headers }: OffersRequest,
    signal: AbortSignal,
  ): Promise<RankedCandidate[]> {
    const response = await (options.fetch ?? fetch)(baseUrl + "/v1/offers", {
      method: "POST",
      headers: {
        ...options.headers,
        ...headers,
        "content-type": "application/json",
        "x-tenant-id": tenantId,
      },
      body: JSON.stringify({ rulesetId, context }),
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return [];
    }
    const data: unknown = await response.json();
    if (!isRecord(data)) return [];
    const candidates = data.candidates ?? data.offers;
    return Array.isArray(candidates) ? candidates.flatMap(normalizeCandidate) : [];
  }

  return {
    async fetchOffers(request, signal = request.signal) {
      if (signal?.aborted) return [];
      const controller = new AbortController();
      const abort = () => controller.abort();
      const cancelled = new Promise<RankedCandidate[]>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve([]), { once: true });
      });
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, timeoutMs);
      try {
        return await Promise.race([load(request, controller.signal).catch(() => []), cancelled]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
    },
  };
}
