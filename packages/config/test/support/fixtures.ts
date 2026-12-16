import { SCHEMA_VERSION, type ConvertProfile } from "../../src/schema.ts";

export function makeSampleProfile(): ConvertProfile {
  return {
    schemaVersion: SCHEMA_VERSION,
    host: {
      adapter: "shopify",
      deployment: "shopify",
      shopId: "987654321",
      shopDomain: "demo-merchant.myshopify.com",
      apiVersion: "2026-10",
      scopes: ["read_products", "read_orders", "write_orders"],
      secretSlotRef: "doppler:archway-convert/dev:SHOPIFY_TOKEN",
      webhookSecretSlotRef: "doppler:archway-convert/dev:WEBHOOK_HMAC",
    },
    rulesets: [
      {
        id: "rs_ty_upsell",
        name: "Thank-You Upsell",
        version: 1,
        enabled: true,
        maxResults: 2,
        rules: [
          {
            id: "r_default",
            priority: 10,
            match: "all",
            conditions: [{ type: "cart_subtotal", minCents: 2500 }],
            action: {
              type: "static_variants",
              variantIds: ["var_upsell_1", "var_upsell_2"],
              excludeInCart: true,
              discountPercent: 15,
            },
          },
        ],
      },
      {
        id: "rs_gift_wrap",
        name: "Gift Wrap Add-On",
        version: 1,
        enabled: true,
        maxResults: 1,
        rules: [
          {
            id: "r_no_gift_wrap",
            priority: 1,
            match: "all",
            conditions: [
              {
                type: "line_attribute",
                key: "_gift_wrap",
                operator: "equals",
                value: "true",
                scope: "no_line",
              },
            ],
            action: {
              type: "static_variants",
              variantIds: ["var_gift_wrap"],
              customAttributes: [{ key: "_gift_wrap", value: "true" }],
            },
          },
        ],
      },
    ],
    blocks: [
      {
        key: "blk_ty_upsell",
        surface: "thank_you",
        slot: "thank_you_after_details",
        blockType: "upsell_offer",
        displayOrder: 1,
        enabled: true,
        rulesetKey: "rs_ty_upsell",
        heading: "Complete your gift order",
        maxItems: 2,
        ctaLabel: "Add to order",
        experimentKey: "exp_ty_monetize",
      },
      {
        key: "blk_ty_holdout",
        surface: "thank_you",
        slot: "thank_you_after_details",
        blockType: "control_holdout",
        displayOrder: 1,
        enabled: true,
        experimentKey: "exp_ty_monetize",
        label: "Thank-You Monetize Control Holdout",
      },
      {
        key: "blk_ty_survey",
        surface: "thank_you",
        slot: "thank_you_after_details",
        blockType: "survey_card",
        displayOrder: 2,
        enabled: true,
        surveyKey: "srv_hdyhau",
      },
      {
        key: "blk_cart_progress",
        surface: "cart",
        slot: "cart_drawer_top",
        blockType: "smart_cart_progress_bar",
        displayOrder: 1,
        enabled: true,
        currencyCode: "USD",
        tiers: [
          {
            thresholdCents: 5000,
            rewardType: "free_shipping",
            label: "Free US Shipping",
            completedLabel: "Unlocked Free US Shipping",
          },
          {
            thresholdCents: 8500,
            rewardType: "percent_discount",
            label: "10% Off Bundle",
            discountPercent: 10,
          },
        ],
      },
    ],
    surveys: [
      {
        key: "srv_hdyhau",
        slot: "thank_you_after_details",
        prompt: "How did you hear about us?",
        options: [
          { key: "instagram", label: "Instagram" },
          { key: "tiktok", label: "TikTok" },
          { key: "friend", label: "Friend or family" },
        ],
        randomizeOptions: true,
        allowOther: true,
        otherLabel: "Other",
        skipReturningCustomers: true,
        metafieldNamespace: "archway_convert",
        metafieldKey: "attribution_source",
        enabled: true,
      },
    ],
    experiments: [
      {
        key: "exp_ty_monetize",
        name: "Thank-You Upsell Lift Test",
        surface: "thank_you",
        slot: "thank_you_after_details",
        status: "running",
        variants: [
          { variantKey: "control", weight: 20, isHoldout: true, blockKey: "blk_ty_holdout" },
          { variantKey: "upsell_v1", weight: 80, isHoldout: false, blockKey: "blk_ty_upsell" },
        ],
      },
    ],
    landingPages: [
      {
        key: "lp_holiday_gift",
        slug: "holiday-gift-guide",
        title: "Holiday Gift Guide",
        cmsDocumentRef: "cms://documents/holiday-gift-guide",
        mdxBlocksRef: "mdx://bundles/holiday-hero-v1",
        rulesetKey: "rs_ty_upsell",
        offerBindings: [
          {
            slotKey: "hero_primary",
            variantId: "var_upsell_1",
            badge: "Best Seller",
          },
        ],
        targeting: {
          utmSources: ["meta", "tiktok"],
          countries: ["US", "CA"],
        },
        enabled: true,
      },
    ],
  };
}
