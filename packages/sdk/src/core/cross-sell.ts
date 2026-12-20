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
import {
  evaluatePromoCountdown,
  evaluatePromoOverlay,
  evaluateSmartBar,
  type PromoCountdownConfig,
  type PromoOverlayConfig,
  type SmartBarConfig,
} from "./promo-kit.js";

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

const MAX_API_RESPONSE_BYTES = 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

type Parse = (value: unknown) => unknown;
const when =
  (test: (value: unknown) => boolean): Parse =>
  (value) =>
    test(value) ? value : undefined;
const oneOf = (...values: unknown[]) => when((value) => values.includes(value));
const str = when((value) => typeof value === "string");
const text = when(
  (value) =>
    typeof value === "string" && !!value.trim() && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value),
);
const flowKey = when((value) => typeof value === "string" && /^\w[\w.-]{0,127}$/.test(value));
const listOf =
  (item: Parse): Parse =>
  (value) => {
    if (!Array.isArray(value)) return undefined;
    const items = value.map(item);
    return items.includes(undefined) ? undefined : items;
  };
const shape =
  (fields: Readonly<Record<string, Parse>>, required: readonly string[] = []): Parse =>
  (value) => {
    if (!isRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(fields)) {
      if (value[key] == null) {
        if (required.includes(key)) return undefined;
        continue;
      }
      const parsed = parse(value[key]);
      if (parsed === undefined) return undefined;
      out[key] = parsed;
    }
    return out;
  };

const parseCandidate = shape(
  {
    variantId: when((value) => typeof value === "string" && !!value.trim()),
    sourceRuleId: str,
    actionType: oneOf("static_variants", "collection_filter", "copurchase", "variant_upgrade"),
    score: when(Number.isFinite),
    customAttributes: listOf(shape({ key: str, value: str }, ["key", "value"])),
    badge: str,
    discountPercent: when((value) => typeof value === "number" && value >= 0 && value <= 100),
    priceDeltaCents: when(Number.isSafeInteger),
    upgradeFromVariantId: str,
    attributeBinding: shape(
      {
        mode: oneOf("static", "inherit_from_cart", "requires_configuration"),
        requiredKeys: listOf(text),
        optionalKeys: listOf(text),
        sourceStrategy: oneOf("trigger_line", "primary_line", "any_matching_line"),
        missingPolicy: oneOf(
          "hide",
          "launch_configurator",
          "fallback_static",
          "configure",
          "error",
        ),
        configuratorFlowKey: flowKey,
        presetKey: flowKey,
      },
      ["mode"],
    ),
    copyOverride: shape({ heading: text, subheading: text, ctaLabel: text, badge: text }),
  },
  ["variantId", "sourceRuleId", "actionType", "score", "customAttributes"],
);

function normalizeCandidate(value: unknown): RankedCandidate[] {
  const candidate = parseCandidate(value);
  return candidate ? [candidate as RankedCandidate] : [];
}

export interface PromosRequest {
  readonly subjectToken?: string | undefined;
  readonly kind?: "promo_bar" | "promo_overlay" | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type StorefrontPromoCountdown =
  | {
      readonly mode: "fixed";
      readonly endsAtIso: string;
      readonly message?: string | undefined;
      readonly onExpire?: "hide" | "show_expired_message" | undefined;
      readonly expiredMessage?: string | undefined;
    }
  | {
      readonly mode: "evergreen";
      readonly durationSeconds: number;
      readonly startedAtMs?: number | undefined;
      readonly message?: string | undefined;
      readonly onExpire?: "hide" | "show_expired_message" | undefined;
      readonly expiredMessage?: string | undefined;
    };

export type StorefrontPromo =
  | {
      readonly kind: "promo_bar";
      readonly config: SmartBarConfig;
      readonly countdown?: StorefrontPromoCountdown | undefined;
    }
  | {
      readonly kind: "promo_overlay";
      readonly config: PromoOverlayConfig;
    };

function normalizeCountdown(value: unknown): StorefrontPromoCountdown {
  if (
    !isRecord(value) ||
    (value.mode === "fixed" ? typeof value.endsAtIso !== "string" : value.mode !== "evergreen")
  )
    throw new RangeError("Invalid countdown");
  evaluatePromoCountdown({ startedAtMs: 0, ...value } as unknown as PromoCountdownConfig, 0);
  return value as unknown as StorefrontPromoCountdown;
}

function normalizePromo(value: unknown): StorefrontPromo[] {
  if (!isRecord(value) || !isRecord(value.config) || typeof value.config.enabled !== "boolean")
    return [];
  const context = { pathname: "/" };
  try {
    if (value.kind === "promo_bar") {
      const config = { ...value.config } as unknown as SmartBarConfig;
      evaluateSmartBar(config, { context });
      const countdown =
        value.countdown === undefined ? undefined : normalizeCountdown(value.countdown);
      return [{ kind: "promo_bar", config, ...(countdown && { countdown }) }];
    }
    if (value.kind === "promo_overlay") {
      const { leadCapture, incentive, ...rest } = value.config;
      if (leadCapture !== undefined && !isRecord(leadCapture)) return [];
      let config: Record<string, unknown> = rest;
      if (leadCapture) {
        const { campaignsWebhookSlotRef: _stripped, ...safeLead } = leadCapture;
        config = { ...rest, leadCapture: safeLead };
      } else if (incentive !== undefined) config = { ...rest, incentive };
      const overlay = config as unknown as PromoOverlayConfig;
      evaluatePromoOverlay(overlay, { context, nowMs: 0 });
      return [{ kind: "promo_overlay", config: overlay }];
    }
  } catch {}
  return [];
}

export interface ConvertApiClient {
  fetchOffers(request: OffersRequest, signal?: AbortSignal | undefined): Promise<RankedCandidate[]>;
  /** Drops promos the evaluators reject. Overlays with `leadCapture` never include `incentive`. */
  fetchPromos(
    request?: PromosRequest,
    signal?: AbortSignal | undefined,
  ): Promise<StorefrontPromo[]>;
}

function apiBaseUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    const local =
      url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (
      (url.protocol === "https:" || local) &&
      !url.username &&
      !url.password &&
      url.href === url.origin + url.pathname
    )
      return url.href.replace(/\/+$/, "");
  } catch {}
  throw new RangeError("baseUrl must be an https:// URL without credentials, query or fragment");
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader || Number(response.headers.get("content-length")) > MAX_API_RESPONSE_BYTES) {
    void reader?.cancel().catch(() => {});
    return null;
  }
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength;
    if (bytes > MAX_API_RESPONSE_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export function createConvertApiClient(options: ConvertApiOptions): ConvertApiClient {
  const baseUrl = apiBaseUrl(options.baseUrl);
  const tenantId = options.tenantId.trim();
  if (!tenantId) throw new RangeError("tenantId is required");
  const timeout = options.timeoutMs ?? 2000;
  const timeoutMs = Number.isFinite(timeout) ? Math.min(10000, Math.max(1, timeout)) : 2000;

  async function withTimeout<T>(
    signal: AbortSignal | undefined,
    run: (abortSignal: AbortSignal) => Promise<T[]>,
  ): Promise<T[]> {
    if (signal?.aborted) return [];
    const controller = new AbortController();
    const abort = () => controller.abort();
    const cancelled = new Promise<T[]>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve([]), { once: true });
    });
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    try {
      return await Promise.race([run(controller.signal).catch(() => []), cancelled]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function postJson(
    path: string,
    payload: unknown,
    headers: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<unknown> {
    const merged = new Headers(options.headers);
    new Headers(headers).forEach((value, name) => merged.set(name, value));
    merged.set("content-type", "application/json");
    merged.set("x-tenant-id", tenantId);
    const response = await (options.fetch ?? fetch)(baseUrl + path, {
      method: "POST",
      headers: Object.fromEntries(merged),
      body: JSON.stringify(payload),
      signal,
      redirect: "error",
      credentials: "omit",
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    return readBoundedJson(response);
  }

  return {
    fetchOffers(request, signal = request.signal) {
      return withTimeout(signal, async (abortSignal) => {
        const data = await postJson(
          "/v1/offers",
          { rulesetId: request.rulesetId, context: request.context },
          request.headers,
          abortSignal,
        );
        if (!isRecord(data)) return [];
        const candidates = data.candidates ?? data.offers;
        return Array.isArray(candidates) ? candidates.flatMap(normalizeCandidate) : [];
      });
    },
    fetchPromos(request = {}, signal = request.signal) {
      return withTimeout(signal, async (abortSignal) => {
        const body = {
          ...(request.subjectToken !== undefined ? { subjectToken: request.subjectToken } : {}),
          ...(request.kind !== undefined ? { kind: request.kind } : {}),
        };
        const data = await postJson("/v1/promos", body, request.headers, abortSignal);
        if (!isRecord(data) || !Array.isArray(data.promos)) return [];
        return data.promos.flatMap(normalizePromo);
      });
    },
  };
}
