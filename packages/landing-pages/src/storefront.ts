import { currencyDigitsOrUndefined } from "@archwayai/convert-config/currency";
import type { LineAttribute, UtmContext } from "@archwayai/convert-rules-engine";
import { z } from "zod";

const PUBLIC_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_PUBLIC_SUFFIX = /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/;

/**
 * The parsed `https:` URL when it names a public DNS host without credentials, or undefined. IP literals (every
 * IPv4 encoding and all IPv6), single-label names and `localhost`, `.local`, `.internal`, `.localdomain` and
 * `.home.arpa` hosts are refused, so loopback, private, link-local and metadata addresses are unreachable.
 */
function publicHttpsUrl(value: string): URL | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    PUBLIC_HOSTNAME.test(url.hostname) &&
    !NON_PUBLIC_SUFFIX.test(url.hostname)
    ? url
    : undefined;
}

/** Largest Storefront API response body read, in bytes. */
export const MAX_STOREFRONT_RESPONSE_BYTES = 2 * 1024 * 1024;

const attributeKeys = z
  .array(
    z
      .string()
      .regex(/^[^<>\p{Cc}\p{Cf}\u2028\u2029]{1,128}$/u)
      .refine((key) => !!key.trim()),
  )
  .readonly();
const flowKey = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
export const AttributeBindingSchema = z
  .strictObject({
    mode: z.enum(["static", "inherit_from_cart", "requires_configuration"]),
    requiredKeys: attributeKeys.optional(),
    optionalKeys: attributeKeys.optional(),
    sourceStrategy: z.enum(["trigger_line", "primary_line", "any_matching_line"]).optional(),
    configuratorFlowKey: flowKey.optional(),
    presetKey: flowKey.optional(),
    missingPolicy: z
      .enum(["hide", "launch_configurator", "fallback_static", "configure", "error"])
      .optional(),
  })
  .readonly();

export type AttributeBinding = z.infer<typeof AttributeBindingSchema>;

export const LandingPageFlowBindingSchema = z
  .strictObject({
    slotKey: flowKey,
    variantKey: flowKey.optional(),
    configuratorFlowKey: flowKey,
    presetKey: flowKey.optional(),
  })
  .readonly();

export type LandingPageFlowBinding = z.infer<typeof LandingPageFlowBindingSchema>;

export type OfferAction =
  | { readonly type: "add" }
  | {
      readonly type: "configure";
      readonly configuratorFlowKey: string;
      readonly presetKey?: string | undefined;
      readonly attribution: {
        readonly lpKey: string;
        readonly experimentKey?: string | undefined;
        readonly variantKey?: string | undefined;
        readonly utm: UtmContext;
      };
    };

export interface OfferBinding {
  readonly attributeBinding?: AttributeBinding | undefined;
  readonly slotKey: string;
  readonly variantId: string;
  readonly sellingPlanId?: string | undefined;
  readonly badge?: string | undefined;
  readonly customAttributes?: readonly LineAttribute[] | undefined;
}

const money = z.object({ amount: z.string(), currencyCode: z.string().regex(/^[A-Z]{3}$/) });
const prices = z.object({ price: money, compareAtPrice: money.nullish() });
const variantSchema = prices.extend({
  id: z.string().min(1),
  title: z.string(),
  availableForSale: z.boolean(),
  // An image that is not a public `https:` URL is dropped rather than rendered.
  image: z
    .object({ url: z.string(), altText: z.string().nullable() })
    .nullish()
    .transform((image) => (image && publicHttpsUrl(image.url) ? image : null)),
  product: z.object({
    id: z.string(),
    handle: z.string(),
    title: z.string(),
    tags: z.array(z.string()),
    requiresSellingPlan: z.boolean().optional(),
  }),
  sellingPlanAllocations: z
    .object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }).optional(),
      nodes: z.array(
        z.object({ sellingPlan: z.object({ id: z.string() }), priceAdjustments: z.array(prices) }),
      ),
    })
    .optional(),
});
export type StorefrontVariant = z.input<typeof variantSchema>;

export interface HydratedOffer extends OfferBinding {
  readonly action?: OfferAction | undefined;
  readonly title: string;
  readonly availableForSale: true;
  readonly priceCents: number;
  readonly compareAtPriceCents: number | null;
  readonly currencyCode: string;
  readonly product: StorefrontVariant["product"];
  readonly image: NonNullable<StorefrontVariant["image"]> | null;
}

export interface StorefrontOfferResolver {
  resolve(
    bindings: readonly OfferBinding[],
    signal?: AbortSignal | undefined,
  ): Promise<HydratedOffer[]>;
}

/** ISO 4217 minor-unit digits. Never ICU's display digits, which are 0 for IDR, HUF, COP, AFN and ALL. */
function currencyDigits(currency: string): number {
  const digits = currencyDigitsOrUndefined(currency);
  if (digits === undefined) throw new RangeError("Unknown ISO 4217 currency");
  return digits;
}

function minorUnits(amount: string, digits: number): number {
  const [whole = "", fraction = ""] = amount.split(".");
  if (!/^\d+(?:\.\d+)?$/.test(amount) || /[1-9]/.test(fraction.slice(digits)))
    throw new RangeError("Invalid Storefront minor units");
  const value = Number(whole + fraction.slice(0, digits).padEnd(digits, "0"));
  if (!Number.isSafeInteger(value))
    throw new RangeError("Storefront price exceeds safe integer range");
  return value;
}

function hydrate(
  bindings: readonly OfferBinding[],
  variants: readonly StorefrontVariant[],
): HydratedOffer[] {
  const byId = new Map(variants.map((v) => [v.id, v]));
  const offers: HydratedOffer[] = [];
  for (const binding of bindings) {
    const variant = byId.get(binding.variantId);
    if (!variant?.availableForSale) continue;
    if (!binding.sellingPlanId && variant.product.requiresSellingPlan) continue;
    const selected = binding.sellingPlanId
      ? variant.sellingPlanAllocations?.nodes.find(
          (a) => a.sellingPlan.id === binding.sellingPlanId,
        )?.priceAdjustments[0]
      : variant;
    if (!selected) continue;
    const { price, compareAtPrice } = selected;
    const { currencyCode } = price;
    if (compareAtPrice && compareAtPrice.currencyCode !== currencyCode)
      throw new RangeError("Inconsistent Storefront currencies");
    const digits = currencyDigits(currencyCode);
    offers.push({
      ...binding,
      title: variant.title,
      availableForSale: true,
      product: variant.product,
      image: variant.image ?? null,
      currencyCode,
      priceCents: minorUnits(price.amount, digits),
      compareAtPriceCents: compareAtPrice ? minorUnits(compareAtPrice.amount, digits) : null,
    });
  }
  return offers;
}

export function createMemoryStorefrontResolver(
  variants: readonly StorefrontVariant[],
): StorefrontOfferResolver {
  return {
    async resolve(bindings, signal) {
      signal?.throwIfAborted();
      return hydrate(bindings, z.array(variantSchema).parse(variants));
    },
  };
}

const query = `query LandingPageOffers($variantIds: [ID!]!, $after: String, $includeSellingPlans: Boolean!) {
 nodes(ids: $variantIds) {
  __typename
  ... on ProductVariant {
   id title availableForSale
   price { amount currencyCode }
   compareAtPrice { amount currencyCode }
   image { url altText }
   product { id handle title tags requiresSellingPlan }
   sellingPlanAllocations(first: 50, after: $after) @include(if: $includeSellingPlans) {
    pageInfo { hasNextPage endCursor }
    nodes {
     sellingPlan { id }
     priceAdjustments {
      price { amount currencyCode }
      compareAtPrice { amount currencyCode }
     }
    }
   }
  }
 }
}`;

const envelopeSchema = z.object({
  errors: z.array(z.object({ extensions: z.unknown().optional() })).optional(),
  data: z.unknown().optional(),
});
const dataSchema = z.object({
  nodes: z.array(
    z
      .looseObject({ __typename: z.unknown().optional(), availableForSale: z.unknown().optional() })
      .nullable(),
  ),
});

/** Storefront GraphQL failure. The message never carries upstream error text, only a count and known codes. */
export class StorefrontGraphqlError extends Error {
  override name = "StorefrontGraphqlError";
}

const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function graphqlError(errors: readonly { readonly extensions?: unknown }[]) {
  const codes = new Set<string>();
  for (const error of errors) {
    const extensions = error.extensions;
    const code =
      extensions && typeof extensions === "object" && "code" in extensions
        ? extensions.code
        : undefined;
    if (typeof code === "string" && ERROR_CODE.test(code)) codes.add(code);
  }
  const detail = codes.size ? ` (${[...codes].toSorted().join(", ")})` : "";
  return new StorefrontGraphqlError(`Storefront GraphQL errors: ${errors.length}${detail}`);
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_STOREFRONT_RESPONSE_BYTES)) {
    await response.body?.cancel().catch(() => {});
    throw new RangeError("Storefront response too large");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError("Empty Storefront response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > MAX_STOREFRONT_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new RangeError("Storefront response too large");
    }
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export interface StorefrontResolverOptions {
  origin: string;
  headers?: Readonly<Record<string, string>> | undefined;
  fetch?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  maxSellingPlanPages?: number | undefined;
}

export function createStorefrontResolver(
  options: StorefrontResolverOptions,
): StorefrontOfferResolver {
  const { timeoutMs = 5_000, maxSellingPlanPages = 10 } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new RangeError("Expected finite positive timeoutMs");
  if (!Number.isInteger(maxSellingPlanPages) || maxSellingPlanPages <= 0)
    throw new RangeError("Expected positive integer maxSellingPlanPages");
  const origin = publicHttpsUrl(options.origin);
  if (!origin)
    throw new RangeError("Expected a public https: Storefront origin without credentials");
  const endpoint = new URL("/api/2026-10/graphql.json", origin.origin);
  const request = options.fetch ?? fetch;
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json");

  async function fetchVariants(
    variantIds: string[],
    includeSellingPlans: boolean,
    signal?: AbortSignal,
    after?: string,
  ) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const response = await request(endpoint, {
      method: "POST",
      headers,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      redirect: "error",
      credentials: "omit",
      body: JSON.stringify({ query, variables: { variantIds, after, includeSellingPlans } }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Storefront HTTP ${response.status}`);
    }
    const { errors, data } = envelopeSchema.parse(await readBoundedJson(response));
    if (errors?.length) throw graphqlError(errors);
    return dataSchema.parse(data).nodes.map((node) => {
      if (node?.["__typename"] !== "ProductVariant" || node.availableForSale === false) return null;
      return variantSchema.parse(node);
    });
  }

  async function loadPlans(
    variant: StorefrontVariant,
    plans: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<StorefrontVariant | null> {
    let page = variant.sellingPlanAllocations;
    if (!page?.pageInfo?.hasNextPage) return variant;
    const pending = new Set(plans);
    const nodes: typeof page.nodes = [];
    const seen = new Set<string>();
    while (true) {
      nodes.push(...page.nodes);
      for (const node of page.nodes) pending.delete(node.sellingPlan.id);
      if (!pending.size || !page.pageInfo?.hasNextPage) break;
      if (seen.size + 1 >= maxSellingPlanPages) throw new Error("Selling plan page limit exceeded");
      const cursor = page.pageInfo.endCursor;
      if (!cursor || seen.has(cursor)) throw new Error("Invalid selling plan cursor");
      seen.add(cursor);
      const [next] = await fetchVariants([variant.id], true, signal, cursor);
      if (next === null) return null;
      if (next?.id !== variant.id || !next.sellingPlanAllocations?.pageInfo)
        throw new Error("Inconsistent selling plan page");
      page = next.sellingPlanAllocations;
    }
    return { ...variant, sellingPlanAllocations: { nodes, pageInfo: page.pageInfo } };
  }

  return {
    async resolve(bindings, signal) {
      const plansById = new Map<string, Set<string>>();
      for (const { variantId, sellingPlanId } of bindings) {
        const plans = plansById.get(variantId) ?? new Set<string>();
        if (sellingPlanId) plans.add(sellingPlanId);
        plansById.set(variantId, plans);
      }
      const ids = [...plansById.keys()];
      const variants: StorefrontVariant[] = [];
      for (let i = 0; i < ids.length; i += 250) {
        const batch = ids.slice(i, i + 250);
        const nodes = await fetchVariants(
          batch,
          batch.some((id) => plansById.get(id)?.size),
          signal,
        );
        for (const variant of nodes) {
          if (!variant) continue;
          const plans = plansById.get(variant.id);
          const resolved = plans?.size ? await loadPlans(variant, plans, signal) : variant;
          if (resolved) variants.push(resolved);
        }
      }
      return hydrate(bindings, variants);
    },
  };
}
