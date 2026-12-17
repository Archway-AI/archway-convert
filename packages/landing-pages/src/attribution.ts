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
  if (assignment?.assigned) {
    checkout_experiments[assignment.experimentId] = assignment.variantKey;
    attributes.push(
      { key: "_archway_exp_id", value: assignment.experimentId },
      { key: "_archway_exp_variant", value: assignment.variantKey },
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
  if (assignment?.assigned)
    attributes.push({ key: "checkout_experiments", value: JSON.stringify(checkout_experiments) });
  return { attributes, checkout_experiments };
}

function isExperimentMap(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((variant) => typeof variant === "string")
  );
}

function parseExperiments(value: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(value);
    return isExperimentMap(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function mergeCheckoutAttributionAttributes(
  existingAttributes: readonly LineAttribute[],
  attribution: CheckoutAttribution,
): LineAttribute[] {
  const experiments: Record<string, string> = Object.create(null);
  const attributes: LineAttribute[] = [];
  for (const attribute of existingAttributes) {
    if (attribute.key === "checkout_experiments") {
      Object.assign(experiments, parseExperiments(attribute.value));
    } else if (!/^_archway_(lp|exp|utm)_/.test(attribute.key)) {
      attributes.push(attribute);
    }
  }
  attributes.push(...attribution.attributes.filter(({ key }) => key !== "checkout_experiments"));
  Object.assign(experiments, attribution.checkout_experiments);
  if (Object.keys(experiments).length)
    attributes.push({ key: "checkout_experiments", value: JSON.stringify(experiments) });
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
