import { parseConvertProfile } from "@archwayai/convert-config/schema";

const variants = [
  { variantKey: "control_holdout", weight: 50, isHoldout: true },
  { variantKey: "treatment", weight: 50 },
];

const profile = parseConvertProfile({
  schemaVersion: "1.0.0",
  host: { adapter: "shopify", deployment: "shopify", shopDomain: "example.myshopify.com" },
  rulesets: [
    {
      id: "pairings",
      name: "Tableware pairings",
      maxResults: 1,
      rules: [
        {
          id: "linen",
          priority: 1,
          match: "all",
          conditions: [
            { type: "cart_subtotal", minCents: 5000 },
            { type: "country_code", operator: "in", countries: ["US"] },
          ],
          action: { type: "static_variants", variantIds: ["linen-towel"] },
        },
        {
          id: "coasters",
          priority: 2,
          match: "all",
          conditions: [
            { type: "cart_subtotal", minCents: 2500 },
            { type: "country_code", operator: "in", countries: ["US"] },
          ],
          action: { type: "static_variants", variantIds: ["coaster-set"] },
        },
      ],
    },
    {
      id: "wrapping",
      name: "Gift packaging",
      enabled: false,
      rules: [
        {
          id: "wrap",
          priority: 1,
          match: "all",
          conditions: [{ type: "cart_subtotal", minCents: 2500 }],
          action: { type: "static_variants", variantIds: ["gift-wrap"] },
        },
      ],
    },
  ],
  blocks: [
    {
      key: "pair",
      surface: "checkout",
      slot: "after_items",
      blockType: "upsell_offer",
      heading: "Complete the set",
      ctaLabel: "Add to order",
      rulesetKey: "pairings",
      experimentKey: "checkout-pair",
      maxItems: 1,
    },
    {
      key: "baseline",
      surface: "checkout",
      slot: "after_items",
      blockType: "control_holdout",
      experimentKey: "checkout-pair",
    },
    {
      key: "source",
      surface: "thank_you",
      slot: "thank_you_after_details",
      blockType: "survey_card",
      surveyKey: "discovery",
    },
    {
      key: "care",
      surface: "order_status",
      slot: "after_details",
      blockType: "callout_banner",
      tone: "info",
      title: "Stoneware care",
      body: "Let pieces cool before rinsing.",
    },
    {
      key: "cart-offer",
      surface: "cart",
      slot: "before_total",
      blockType: "smart_cart_cross_sell",
      heading: "Pairs well with",
      ctaLabel: "Add to cart",
      rulesetKey: "pairings",
    },
    {
      key: "final-offer",
      surface: "post_purchase",
      slot: "after_payment",
      blockType: "post_purchase_funnel",
      steps: [{ stepKey: "tea", heading: "Add a matching teapot", variantId: "teapot" }],
    },
  ],
  experiments: [
    {
      key: "checkout-pair",
      name: "Checkout pairings",
      surface: "checkout",
      slot: "after_items",
      status: "running",
      variants: variants.map((variant) => ({
        ...variant,
        blockKey: variant.isHoldout ? "baseline" : "pair",
      })),
    },
    {
      key: "cart-pair",
      name: "Smart Cart cross-sell",
      surface: "cart",
      slot: "before_total",
      status: "running",
      variants: variants.map((variant) =>
        variant.isHoldout ? variant : { ...variant, blockKey: "cart-offer" },
      ),
    },
    {
      key: "studio-edit",
      name: "Studio collection",
      surface: "landing_page",
      slot: "featured",
      status: "running",
      variants,
    },
  ],
  promoPlacements: [
    {
      kind: "promo_bar",
      key: "studio-weekend-shipping",
      messages: ["Free shipping on the studio collection", "Explore the weekend edit"],
      experimentKey: "studio-edit",
      countdown: { mode: "fixed", endsAtIso: "2027-01-11T00:00:00Z" },
    },
    {
      kind: "promo_overlay",
      key: "tableware-restock",
      heading: "Get the next restock announcement",
      triggers: [{ type: "scroll_percent", minPercent: 60 }],
      enabled: false,
    },
  ],
  surveys: [
    {
      key: "discovery",
      prompt: "How did you first hear about Fieldwork Goods?",
      options: [
        { key: "search", label: "Search" },
        { key: "social", label: "Social media" },
        { key: "referral", label: "Friend or family" },
        { key: "newsletter", label: "Newsletter" },
      ],
    },
  ],
  landingPages: [
    {
      key: "studio",
      slug: "studio-collection",
      title: "The studio collection",
      cmsDocumentRef: "collections/studio",
      mdxBlocksRef: "studio/tableware",
      enabled: true,
      experimentKey: "studio-edit",
      offerBindings: [
        { slotKey: "featured", variantId: "stoneware-mug" },
        { slotKey: "accessories", variantId: "coaster-set" },
      ],
      targeting: {
        utmSources: ["newsletter", "social"],
        utmCampaigns: ["winter-studio"],
        countries: ["US", "CA"],
      },
    },
  ],
});

if (!profile.ok) throw new Error(profile.errors.join("\n"));
export const sample = profile.value;
