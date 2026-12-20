import type { AttributeBinding, OfferAction } from "./storefront.ts";
import type { ProfileLandingPage } from "@archwayai/convert-config";
import type { BucketAssignment, LineAttribute, UtmContext } from "@archwayai/convert-rules-engine";

export interface AttributionAllowlist {
  utmSources?: readonly string[] | undefined;
  utmCampaigns?: readonly string[] | undefined;
}

export interface CheckoutAttribution {
  attributes: LineAttribute[];
  checkout_experiments: Record<string, string>;
}

/** Experiment and variant keys carried in `checkout_experiments`. */
const EXPERIMENT_SLUG = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RESERVED_KEY = /^(?:__proto__|constructor|prototype)$/;
/** Most experiments one cart may carry in `checkout_experiments`. */
export const MAX_CHECKOUT_EXPERIMENTS = 32;
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const validEntry = (key: string, value: unknown): value is string =>
  typeof value === "string" &&
  EXPERIMENT_SLUG.test(key) &&
  !RESERVED_KEY.test(key) &&
  EXPERIMENT_SLUG.test(value);

export function buildCheckoutAttribution(
  page: Pick<ProfileLandingPage, "key" | "slug" | "targeting">,
  utm?: UtmContext,
  assignment?: BucketAssignment,
  allowlist?: AttributionAllowlist,
): CheckoutAttribution {
  const attributes = [
    { key: "_archway_lp_key", value: page.key },
    { key: "_archway_lp_slug", value: page.slug },
  ];
  const checkout_experiments: Record<string, string> = Object.create(null);
  const assigned =
    assignment?.assigned && validEntry(assignment.experimentId, assignment.variantKey)
      ? assignment
      : undefined;
  if (assigned) {
    checkout_experiments[assigned.experimentId] = assigned.variantKey;
    attributes.push(
      { key: "_archway_exp_id", value: assigned.experimentId },
      { key: "_archway_exp_variant", value: assigned.variantKey },
    );
  }
  for (const [key, value, allowed] of [
    ["_archway_utm_source", utm?.utm_source, allowlist?.utmSources ?? page.targeting.utmSources],
    [
      "_archway_utm_campaign",
      utm?.utm_campaign,
      allowlist?.utmCampaigns ?? page.targeting.utmCampaigns,
    ],
  ] as const) {
    if (value && allowed?.includes(value) && /^[a-z0-9_-]{1,128}$/i.test(value))
      attributes.push({ key, value });
  }
  if (assigned)
    attributes.push({ key: "checkout_experiments", value: JSON.stringify(checkout_experiments) });
  return { attributes, checkout_experiments };
}

/** A plain map of at most 32 slug keys to slug values, none of them reserved prototype names. */
function isExperimentMap(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= MAX_CHECKOUT_EXPERIMENTS &&
    entries.every(([key, variant]) => validEntry(key, variant))
  );
}

const JSON_STRING = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const JSON_PAIR = new RegExp(String.raw`\s*(${JSON_STRING})\s*:\s*(${JSON_STRING})\s*([,}])`, "y");

/**
 * Entries of a `checkout_experiments` map in wire order. Objects enumerate integer-like keys such
 * as "33" in ascending numeric order, so order comes from the raw JSON, not the parsed object.
 */
function parseExperimentEntries(raw: string): [string, string][] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isExperimentMap(parsed)) return undefined;
  const body = raw.trim();
  if (!body.startsWith("{")) return undefined;
  const entries = new Map<string, string>();
  if (!/^\{\s*\}$/.test(body)) {
    JSON_PAIR.lastIndex = 1;
    for (;;) {
      const match = JSON_PAIR.exec(body);
      if (!match) return undefined;
      const key: string = JSON.parse(match[1]!);
      if (entries.has(key)) return undefined;
      entries.set(key, JSON.parse(match[2]!));
      if (match[3] === "}") break;
    }
    if (JSON_PAIR.lastIndex !== body.length) return undefined;
  }
  const keys = Object.keys(parsed);
  if (keys.length !== entries.size || keys.some((key) => entries.get(key) !== parsed[key]))
    return undefined;
  return [...entries];
}

/** Serializes entries in the given order; `JSON.stringify` on an object would sort numeric keys. */
const serializeExperimentEntries = (entries: readonly (readonly [string, string])[]) =>
  `{${entries.map(([key, variant]) => `${JSON.stringify(key)}:${JSON.stringify(variant)}`).join(",")}}`;

export function mergeCheckoutAttributionAttributes(
  existingAttributes: readonly LineAttribute[],
  attribution: CheckoutAttribution,
): LineAttribute[] {
  const existing = new Map<string, string>();
  const attributes: LineAttribute[] = [];
  for (const attribute of existingAttributes) {
    if (attribute.key === "checkout_experiments") {
      for (const [key, variant] of parseExperimentEntries(attribute.value) ?? [])
        existing.set(key, variant);
    } else if (!/^_archway_(lp|exp|utm)_/.test(attribute.key)) {
      attributes.push(attribute);
    }
  }
  attributes.push(...attribution.attributes.filter(({ key }) => key !== "checkout_experiments"));
  // Current assignments claim capacity first; earlier ones fill what is left, oldest first. Earlier
  // entries serialize before current ones so the map stays in chronological order, and the total
  // never exceeds the cap, so the serialized map always parses back on the next merge.
  const currentKept = Object.entries(attribution.checkout_experiments)
    .filter((entry): entry is [string, string] => validEntry(entry[0], entry[1]))
    .slice(0, MAX_CHECKOUT_EXPERIMENTS);
  const overridden = new Set(currentKept.map(([key]) => key));
  const existingKept = [...existing]
    .filter(([key, variant]) => !overridden.has(key) && validEntry(key, variant))
    .slice(0, MAX_CHECKOUT_EXPERIMENTS - currentKept.length);
  const experiments = [...existingKept, ...currentKept];
  if (experiments.length)
    attributes.push({
      key: "checkout_experiments",
      value: serializeExperimentEntries(experiments),
    });
  return attributes;
}

function requireId(id: string, name: string) {
  if (!id.trim()) throw new RangeError(`Expected a non-blank ${name}`);
}

export function cartAttributesUpdate(
  cartId: string,
  attribution: CheckoutAttribution,
  existingAttributes: readonly LineAttribute[] = [],
) {
  requireId(cartId, "cartId");
  const attributes = mergeCheckoutAttributionAttributes(existingAttributes, attribution);
  return {
    query: `mutation AttributeLandingPage($cartId: ID!, $attributes: [AttributeInput!]!) {
  cartAttributesUpdate(cartId: $cartId, attributes: $attributes) {
    cart { id checkoutUrl }
    userErrors { code field message }
  }
}`,
    variables: { cartId, attributes },
  };
}

export interface CartLineSelection {
  offer: {
    action?: OfferAction | undefined;
    attributeBinding?: AttributeBinding | undefined;
    variantId: string;
    sellingPlanId?: string | undefined;
    customAttributes?: readonly LineAttribute[] | undefined;
  };
  quantity?: number | undefined;
}

export function cartLinesAdd(cartId: string, selections: readonly CartLineSelection[]) {
  requireId(cartId, "cartId");
  if (!selections.length || selections.length > 250) throw new RangeError("Select 1 to 250 lines");
  const lines = selections.map(({ offer, quantity = 1 }) => {
    if (offer.action?.type === "configure" || (offer.attributeBinding && !offer.action))
      throw new Error("Resolve offer configuration before adding to cart");
    requireId(offer.variantId, "variantId");
    if (
      offer.sellingPlanId !== undefined &&
      (typeof offer.sellingPlanId !== "string" || CONTROL.test(offer.sellingPlanId))
    )
      throw new RangeError("Expected a sellingPlanId without control characters");
    for (const attribute of offer.customAttributes ?? []) {
      if (
        typeof attribute?.key !== "string" ||
        typeof attribute.value !== "string" ||
        CONTROL.test(attribute.key) ||
        CONTROL.test(attribute.value)
      )
        throw new RangeError("Expected cart line attributes without control characters");
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 2147483647)
      throw new RangeError("Expected a positive GraphQL Int quantity");
    return {
      merchandiseId: offer.variantId,
      quantity,
      ...(offer.sellingPlanId && { sellingPlanId: offer.sellingPlanId }),
      ...(offer.customAttributes?.length && { attributes: [...offer.customAttributes] }),
    };
  });
  return {
    query: `mutation AddLandingOffers($cartId: ID!, $lines: [CartLineInput!]!) {
  cartLinesAdd(cartId: $cartId, lines: $lines) {
    warnings { code message target }
    cart { id checkoutUrl }
    userErrors { code field message }
  }
}`,
    variables: { cartId, lines },
  };
}
