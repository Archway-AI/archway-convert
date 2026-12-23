import { describe, expect, it } from "vitest";
import {
  formatMigrationReport,
  ImportInputError,
  importOkendoSurveysExport,
  importPopConvertExport,
  importRebuyExport,
  importVendorConfig,
  type ImportMigrationResult,
} from "../src/importers/index.ts";
import { parseConvertProfile, scanForSecretsOrPii } from "../src/schema.ts";

// Built at runtime so this file never holds a literal that secret scanners flag.
const FAKE_SHOPIFY_TOKEN = ["shpat", "0123456789abcdef0123456789abcdef"].join("_");
const FAKE_PROVIDER_KEY = ["sk-ant", "api03", "AAAAAAAAAAAAAAAAAAAAAAAA"].join("-");
const FAKE_BEARER = `Bearer ${"Zm9vYmFyYmF6cXV4cXV1eDEyMzQ1Ng"}`;
const OWNER_EMAIL = ["merchant.owner", "acme-outdoor.com"].join("@");
const SUPPORT_PHONE = "+1 415 555 0134";

const rebuyExport = {
  shop: { domain: "acme-outdoor.myshopify.com", currency: "usd", ownerEmail: OWNER_EMAIL },
  smartCart: {
    enabled: true,
    tiers: [
      { type: "percentage", minimum: "150.00", label: "10% off unlocked at $150", percentage: 10 },
      {
        type: "free_shipping",
        minimum: 75,
        label: "Free shipping at $75",
        completedLabel: "You got free shipping!",
      },
      {
        type: "product",
        minimum: 200,
        label: "Free beanie at $200",
        variantId: "gid://shopify/ProductVariant/9001",
      },
      { type: "fixed_amount", minimum: 250, label: "$20 off at $250", amount: 20 },
      { type: "mystery_box", minimum: 300, label: "Mystery" },
    ],
    excludedTags: ["gift-card"],
  },
  dataSources: [
    {
      id: 101,
      name: "Tent accessories",
      rules: [
        {
          name: "Big tent carts",
          conditions: [
            { type: "cart_subtotal", operator: "greater_than", value: 100 },
            { type: "cart_has_tag", operator: "any", values: ["tent", "shelter"] },
            { type: "customer_tag", operator: "none", values: ["wholesale"] },
          ],
          output: { type: "collection", collectionId: "gid://shopify/Collection/77", limit: 4 },
        },
        {
          name: "Instagram traffic",
          conditions: [{ type: "utm", param: "source", operator: "equals", value: "instagram" }],
          output: {
            type: "products",
            variantIds: ["gid://shopify/ProductVariant/501"],
            discountPercent: 15,
          },
        },
        {
          name: "Weekend shoppers",
          conditions: [{ type: "day_of_week", operator: "in", values: ["sat", "sun"] }],
          output: { type: "products", variantIds: ["gid://shopify/ProductVariant/502"] },
        },
        {
          name: "Everyone else",
          conditions: [
            {
              type: "cart_has_collection",
              operator: "any",
              values: ["gid://shopify/Collection/12"],
            },
            { type: "country", operator: "in", values: ["us", "CA"] },
          ],
          output: { type: "rebuy_ai", limit: 6 },
        },
      ],
      fallback: { type: "products", variantIds: ["gid://shopify/ProductVariant/600"] },
    },
    {
      id: "ds-ai",
      name: "Bought together",
      rules: [{ conditions: [], output: { type: "ai" } }],
    },
  ],
  widgets: [
    {
      id: 1,
      type: "cart_cross_sell",
      title: "Complete your kit",
      ctaText: "Add",
      dataSourceId: 101,
      limit: 9,
    },
    {
      id: 2,
      type: "checkout_upsell",
      title: "Last chance",
      ctaText: "Add to order",
      dataSourceId: "ds-ai",
      limit: 2,
    },
    {
      id: 3,
      type: "post_purchase",
      steps: [
        {
          id: "a",
          heading: "Add trekking poles?",
          variantId: "gid://shopify/ProductVariant/700",
          discountPercent: 20,
          timerSeconds: 300,
          onAccept: "b",
          onDecline: "c",
        },
        { id: "b", heading: "Questions? Call " + SUPPORT_PHONE, dataSourceId: 101 },
        {
          id: "c",
          heading: "Take 10% off socks",
          variantId: "gid://shopify/ProductVariant/701",
          onDecline: "z",
        },
      ],
    },
    { id: 4, type: "product_page_recommendations", dataSourceId: 101 },
  ],
  smartSearch: { enabled: true },
  smartCollections: [{ id: 1 }],
  monetize: { enabled: true },
  integrations: {
    klaviyo: { apiKey: FAKE_PROVIDER_KEY },
    shopify: { accessToken: FAKE_SHOPIFY_TOKEN },
  },
};

const okendoExport = {
  surveys: [
    {
      id: "srv-1",
      name: "Post purchase attribution",
      status: "active",
      trigger: { type: "post_purchase" },
      incentive: {
        type: "coupon",
        code: "THANKS10",
        label: "10% off your next order",
        autoApply: true,
      },
      targeting: {
        countries: ["us", "GB", "nope"],
        excludeReturningCustomers: true,
        excludeOrderTags: ["wholesale"],
      },
      questions: [
        {
          id: "q1",
          type: "hdyhau",
          title: "How did you hear about us?",
          randomizeOptions: true,
          allowOther: true,
          otherLabel: "Somewhere else",
          options: [
            { id: "o1", label: "Instagram" },
            { id: "o2", label: "Podcast" },
            { id: "o3", label: "A friend (" + OWNER_EMAIL + ")" },
          ],
          branching: [
            { whenOptionId: "o2", questionId: "q2" },
            { whenOptionId: "o1", questionId: "q3" },
          ],
        },
        { id: "q2", type: "text", title: "Which podcast?" },
        {
          id: "q3",
          type: "single_choice",
          title: "Which creator?",
          options: [
            { id: "c1", label: "Trail Talk" },
            { id: "c2", label: "Summit Sam" },
          ],
        },
        {
          id: "q4",
          type: "multiple_choice",
          title: "What will you use it for?",
          maxSelections: 2,
          options: [
            { id: "u1", label: "Camping" },
            { id: "u2", label: "Hiking" },
            { id: "u3", label: "Travel" },
          ],
        },
      ],
    },
    {
      id: "srv-2",
      name: "Order status NPS",
      status: "draft",
      trigger: { type: "order_status" },
      targeting: { productIds: ["gid://shopify/Product/42"] },
      questions: [{ id: "n1", type: "nps", title: "How likely are you to recommend us?" }],
    },
    {
      id: "srv-3",
      name: "Delivery date",
      trigger: { type: "thank_you" },
      questions: [{ id: "d1", type: "date", title: "When is your trip?" }],
    },
    {
      id: "srv-4",
      name: "Onsite exit survey",
      trigger: { type: "onsite" },
      questions: [{ id: "x1", type: "text", title: "Why are you leaving?" }],
    },
    {
      id: "srv-5",
      name: "Email follow-up",
      trigger: { type: "email" },
      questions: [{ id: "e1", type: "nps", title: "Rate us" }],
    },
  ],
  quizzes: [{ id: "quiz-1", name: "Find your boot" }],
};

const popConvertExport = {
  store: { currency: "EUR", contactEmail: OWNER_EMAIL },
  bars: [
    {
      id: "bar-1",
      name: "Free shipping",
      messages: ["Free shipping on orders over €50", "Questions? Email " + OWNER_EMAIL],
      freeShipping: { threshold: "50", completedMessage: "You unlocked free shipping" },
      countdown: {
        endsAt: "2026-12-31T23:59:59Z",
        message: "Sale ends soon",
        expiredMessage: "Sale over",
        onExpire: "show_message",
      },
      cta: { label: "Shop now", url: "/collections/sale" },
      dismissible: true,
      targeting: {
        pathPrefixes: ["/collections", "/products?bad=1"],
        excludePaths: ["/cart"],
        countries: ["DE", "fr"],
        devices: ["Mobile", "desktop"],
      },
    },
    {
      id: "bar-2",
      name: "Flash sale",
      message: "Flash sale",
      countdown: { durationMinutes: 90 },
      cta: { label: "Go", url: "https://user:pass@evil.example.com/" },
    },
  ],
  popups: [
    {
      id: "pop-1",
      name: "Exit offer",
      headline: "Wait! Take 10% off",
      body: "Join our list for early access.",
      triggers: [
        { type: "exit_intent" },
        { type: "scroll", percent: 50 },
        { type: "time_on_page", seconds: 20 },
        { type: "page_views", count: 3 },
      ],
      frequency: { cooldownHours: 24, maxViews: 3, hideAfterSubscribe: true },
      form: {
        fields: ["email", "phone", "birthday"],
        consentText: "I agree to receive marketing texts and emails.",
        submitLabel: "Get my code",
        privacyUrl: "https://acme-outdoor.com/privacy",
      },
      coupon: { code: "WELCOME10", label: "10% off", autoApply: false },
      targeting: { pathPrefixes: ["/products"] },
    },
    {
      id: "pop-2",
      name: "Big cart",
      headline: "Free gift over €100",
      triggers: [{ type: "cart_value", min: 100 }],
      form: { fields: ["email"] },
    },
    { id: "pop-3", type: "spin_wheel", name: "Spin to win", triggers: [{ type: "exit_intent" }] },
    {
      id: "pop-4",
      name: "Click only",
      headline: "Hi",
      triggers: [{ type: "click", selector: "#promo" }],
    },
  ],
  integrations: {
    klaviyo: { oauthToken: FAKE_BEARER, refreshToken: FAKE_PROVIDER_KEY, listId: "XyZ123" },
    mailchimp: { apiKey: FAKE_PROVIDER_KEY },
  },
};

function expectCleanProfile(result: ImportMigrationResult) {
  const parsed = parseConvertProfile(result.profile);
  expect(parsed.ok ? [] : parsed.errors).toEqual([]);
  expect(scanForSecretsOrPii(result.profile)).toEqual([]);
  const serialized = JSON.stringify(result);
  for (const secret of [
    FAKE_SHOPIFY_TOKEN,
    FAKE_PROVIDER_KEY,
    FAKE_BEARER,
    OWNER_EMAIL,
    SUPPORT_PHONE,
  ]) {
    expect(serialized).not.toContain(secret);
  }
  expect(scanForSecretsOrPii(JSON.stringify(result.warnings))).toEqual([]);
}

describe("importRebuyExport", () => {
  const result = importRebuyExport(rebuyExport);

  it("emits a valid, secret-free profile bound to the shop", () => {
    expectCleanProfile(result);
    expect(result.vendor).toBe("rebuy");
    expect(result.profile.host).toMatchObject({
      adapter: "shopify",
      shopDomain: "acme-outdoor.myshopify.com",
    });
    expect(result.summary).toEqual({ rulesets: 2, blocks: 4, promos: 0, surveys: 0 });
  });

  it("maps Smart Cart tiers to an ordered progress bar and drops unknown tier types", () => {
    const bar = result.profile.blocks.find((b) => b.blockType === "smart_cart_progress_bar");
    expect(bar).toMatchObject({
      surface: "cart",
      currencyCode: "USD",
      excludedTags: ["gift-card"],
    });
    expect(bar?.blockType === "smart_cart_progress_bar" && bar.tiers).toEqual([
      {
        thresholdCents: 7500,
        rewardType: "free_shipping",
        label: "Free shipping at $75",
        completedLabel: "You got free shipping!",
      },
      {
        thresholdCents: 15000,
        rewardType: "percent_discount",
        label: "10% off unlocked at $150",
        discountPercent: 10,
      },
      {
        thresholdCents: 20000,
        rewardType: "free_gift",
        label: "Free beanie at $200",
        giftVariantId: "gid://shopify/ProductVariant/9001",
      },
      {
        thresholdCents: 25000,
        rewardType: "fixed_discount",
        label: "$20 off at $250",
        discountCents: 2000,
      },
    ]);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "dropped", path: "$.smartCart.tiers[4]" }),
    );
  });

  it("maps Data Source rules to rulesets, skipping rules it cannot express exactly", () => {
    const [tents, ai] = result.profile.rulesets;
    expect(tents?.rules.map((r) => r.name)).toEqual([
      "Big tent carts",
      "Instagram traffic",
      "Everyone else",
    ]);
    expect(tents?.rules[0]).toMatchObject({
      conditions: [
        { type: "cart_subtotal", minCents: 10001 },
        { type: "cart_contains_tag", operator: "any", tags: ["tent", "shelter"] },
        { type: "customer_tag", operator: "none", tags: ["wholesale"] },
      ],
      action: { type: "collection_filter", collectionId: "gid://shopify/Collection/77", limit: 4 },
    });
    expect(tents?.rules[1]?.conditions).toEqual([
      { type: "utm_param", param: "utm_source", operator: "equals", value: "instagram" },
    ]);
    expect(tents?.rules[2]).toMatchObject({
      conditions: [
        {
          type: "cart_contains_collection",
          operator: "any",
          collectionIds: ["gid://shopify/Collection/12"],
        },
        { type: "country_code", operator: "in", countries: ["US", "CA"] },
      ],
      action: { type: "copurchase", source: "cart_products", limit: 6 },
    });
    expect(tents?.fallbackAction).toMatchObject({
      type: "static_variants",
      variantIds: ["gid://shopify/ProductVariant/600"],
    });
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "dropped", path: "$.dataSources[0].rules[2]" }),
    );
    expect(ai?.rules[0]?.action).toMatchObject({ type: "copurchase" });
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "approximated", path: "$.dataSources[1].fallback" }),
    );
  });

  it("maps widgets to cart, checkout and post-purchase blocks", () => {
    const byType = Object.fromEntries(result.profile.blocks.map((b) => [b.blockType, b]));
    expect(byType["smart_cart_cross_sell"]).toMatchObject({
      surface: "cart",
      heading: "Complete your kit",
      maxItems: 6,
      rulesetKey: result.profile.rulesets[0]?.id,
    });
    expect(byType["upsell_offer"]).toMatchObject({
      surface: "checkout",
      ctaLabel: "Add to order",
      maxItems: 2,
    });
    const funnel = byType["post_purchase_funnel"];
    expect(funnel?.blockType === "post_purchase_funnel" && funnel.steps).toMatchObject([
      {
        stepKey: "step-a",
        discountPercent: 20,
        timerSeconds: 300,
        acceptNextStepKey: "step-b",
        declineNextStepKey: "step-c",
      },
      { stepKey: "step-b", heading: "Questions? Call [redacted]" },
      { stepKey: "step-c" },
    ]);
    expect(
      funnel?.blockType === "post_purchase_funnel" && funnel.steps[2]?.declineNextStepKey,
    ).toBeUndefined();
  });

  it("reports Smart Search, Smart Collections, Monetize and unknown widgets as unmapped", () => {
    expect(result.unmappedFeatures).toEqual([
      "Rebuy product_page_recommendations widget",
      "Rebuy Smart Search",
      "Rebuy Smart Collections",
      "Rebuy Monetize",
    ]);
  });

  it("records scrubbed secrets and personal data by path only", () => {
    const scrubbed = result.warnings.filter(
      (w) => w.code === "secret_scrubbed" || w.code === "pii_scrubbed",
    );
    expect(scrubbed.map((w) => [w.code, w.path])).toEqual(
      expect.arrayContaining([
        ["pii_scrubbed", "$.shop.ownerEmail"],
        ["secret_scrubbed", "$.integrations.klaviyo.apiKey"],
        ["secret_scrubbed", "$.integrations.shopify.accessToken"],
        ["pii_scrubbed", "$.widgets[2].steps[1].heading"],
      ]),
    );
  });

  it("is deterministic", () => {
    expect(importRebuyExport(structuredClone(rebuyExport))).toEqual(result);
  });
});

describe("importOkendoSurveysExport", () => {
  const result = importOkendoSurveysExport(okendoExport);

  it("emits a valid, PII-free profile with one survey card per survey", () => {
    expectCleanProfile(result);
    expect(result.summary).toEqual({ rulesets: 0, blocks: 4, promos: 0, surveys: 4 });
    for (const block of result.profile.blocks) {
      expect(block.blockType).toBe("survey_card");
      expect(result.profile.surveys.map((s) => s.key)).toContain(
        block.blockType === "survey_card" && block.surveyKey,
      );
    }
  });

  it("maps HDYHAU with branching follow-ups, coupon incentive and targeting", () => {
    const [hdyhau] = result.profile.surveys;
    expect(hdyhau).toMatchObject({
      slot: "thank_you_after_details",
      prompt: "How did you hear about us?",
      questionType: "single_choice",
      randomizeOptions: true,
      allowOther: true,
      otherLabel: "Somewhere else",
      metafieldKey: "attribution_source",
      skipReturningCustomers: true,
      targetCountries: ["US", "GB"],
      excludeOrderTags: ["wholesale"],
      incentive: { couponCode: "THANKS10", label: "10% off your next order", autoApply: true },
      enabled: true,
    });
    expect(hdyhau?.options.map((o) => o.label)).toEqual([
      "Instagram",
      "Podcast",
      "A friend [redacted]",
    ]);
    expect(hdyhau?.followUpQuestions).toEqual([
      { parentOptionKey: "podcast", prompt: "Which podcast?", allowFreeText: true },
      {
        parentOptionKey: "instagram",
        prompt: "Which creator?",
        options: [
          { key: "trail-talk", label: "Trail Talk" },
          { key: "summit-sam", label: "Summit Sam" },
        ],
        allowFreeText: false,
      },
    ]);
  });

  it("maps multi-select, NPS and date questions to their surfaces", () => {
    const [, multi, nps, date] = result.profile.surveys;
    expect(multi).toMatchObject({
      questionType: "multi_response",
      maxSelections: 2,
      metafieldKey: "okendo_survey_2",
    });
    expect(nps).toMatchObject({
      questionType: "nps",
      slot: "order_status_after_details",
      enabled: false,
      targetProductIds: ["gid://shopify/Product/42"],
    });
    expect(date).toMatchObject({ questionType: "date", slot: "thank_you_after_details" });
    const npsCard = result.profile.blocks.find(
      (b) => b.blockType === "survey_card" && b.surveyKey === nps?.key,
    );
    expect(npsCard).toMatchObject({
      surface: "order_status",
      slot: "order_status_after_details",
      enabled: false,
    });
  });

  it("reports onsite and email triggers and Quizzes as unmapped", () => {
    expect(result.unmappedFeatures).toEqual([
      "Okendo onsite survey trigger",
      "Okendo email survey trigger",
      "Okendo Quizzes",
    ]);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "unsupported", path: "$.surveys[3].trigger" }),
    );
  });

  it("is deterministic", () => {
    expect(importOkendoSurveysExport(structuredClone(okendoExport))).toEqual(result);
  });
});

describe("importPopConvertExport", () => {
  const result = importPopConvertExport(popConvertExport);
  const promos = result.profile.promoPlacements ?? [];

  it("emits a valid, secret-free profile", () => {
    expectCleanProfile(result);
    expect(result.summary).toEqual({ rulesets: 0, blocks: 0, promos: 4, surveys: 0 });
  });

  it("maps smart bars with free shipping, countdowns and targeting", () => {
    expect(promos[0]).toEqual({
      kind: "promo_bar",
      key: "popconvert-bar-free-shipping",
      enabled: true,
      messages: ["Free shipping on orders over €50", "Questions? Email [redacted]"],
      freeShippingThresholdCents: 5000,
      currencyCode: "EUR",
      completedMessage: "You unlocked free shipping",
      dismissible: true,
      ctaLabel: "Shop now",
      ctaHref: "/collections/sale",
      countdown: {
        mode: "fixed",
        endsAtIso: "2026-12-31T23:59:59.000Z",
        message: "Sale ends soon",
        expiredMessage: "Sale over",
        onExpire: "show_expired_message",
      },
      targeting: {
        countries: ["DE", "FR"],
        devices: ["mobile", "desktop"],
        suppressOnPaths: ["/cart"],
        pathPrefixes: ["/collections"],
      },
    });
    expect(promos[1]).toMatchObject({ countdown: { mode: "evergreen", durationSeconds: 5400 } });
    expect(promos[1]).not.toHaveProperty("ctaHref");
  });

  it("maps popups with triggers, frequency caps, consented lead capture and coupons", () => {
    expect(promos[2]).toMatchObject({
      kind: "promo_overlay",
      heading: "Wait! Take 10% off",
      triggers: [
        { type: "exit_intent" },
        { type: "scroll_percent", minPercent: 50 },
        { type: "dwell_seconds", minSeconds: 20 },
      ],
      frequency: { cooldownHours: 24, maxImpressions: 3, suppressAfterConversion: true },
      leadCapture: {
        channels: ["email", "sms"],
        consentRequired: true,
        consentText: "I agree to receive marketing texts and emails.",
        submitLabel: "Get my code",
        privacyPolicyHref: "https://acme-outdoor.com/privacy",
      },
      incentive: { couponCode: "WELCOME10", label: "10% off", autoApply: false },
      targeting: { includePathPrefixes: ["/products"] },
    });
    expect(promos[3]).toMatchObject({
      triggers: [{ type: "cart_value", minCents: 10000 }],
      leadCapture: { channels: ["email"], consentRequired: true },
    });
  });

  it("reports Spin-to-Win and ESP integrations as unmapped and scrubs their tokens", () => {
    expect(result.unmappedFeatures).toEqual([
      "Pop Convert Spin-to-Win wheel",
      "Pop Convert klaviyo integration",
      "Pop Convert mailchimp integration",
    ]);
    const scrubbed = result.warnings.filter((w) => w.code === "secret_scrubbed").map((w) => w.path);
    expect(scrubbed).toEqual(
      expect.arrayContaining([
        "$.integrations.klaviyo.oauthToken",
        "$.integrations.klaviyo.refreshToken",
        "$.integrations.mailchimp.apiKey",
        "$.bars[1].cta.url",
      ]),
    );
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "dropped", path: "$.popups[3]" }),
    );
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "unsupported", path: "$.popups[0].triggers[3]" }),
    );
  });

  it("is deterministic", () => {
    expect(importPopConvertExport(structuredClone(popConvertExport))).toEqual(result);
  });
});

describe("importVendorConfig and formatMigrationReport", () => {
  it("dispatches by vendor and rejects unknown vendors and malformed exports", () => {
    expect(importVendorConfig("rebuy", rebuyExport)).toEqual(importRebuyExport(rebuyExport));
    expect(importVendorConfig("okendo-surveys", okendoExport).vendor).toBe("okendo-surveys");
    expect(importVendorConfig("pop-convert", popConvertExport).vendor).toBe("pop-convert");
    expect(() => importVendorConfig("klaviyo" as never, {})).toThrow(/Unknown import vendor/);
    expect(() => importVendorConfig("okendo-surveys", { surveys: "nope" })).toThrow(
      ImportInputError,
    );
  });

  it("honours host and currency options", () => {
    const result = importVendorConfig(
      "pop-convert",
      { bars: [{ id: 1, message: "Hi", freeShipping: { threshold: 40 } }] },
      {
        currencyCode: "GBP",
        host: { adapter: "commerce", deployment: "eu-1" },
      },
    );
    expect(result.profile.host).toMatchObject({ adapter: "commerce", deployment: "eu-1" });
    expect(result.profile.promoPlacements?.[0]).toMatchObject({
      currencyCode: "GBP",
      freeShippingThresholdCents: 4000,
    });
  });

  it("renders a Markdown gap report without secrets or personal data", () => {
    for (const result of [
      importRebuyExport(rebuyExport),
      importOkendoSurveysExport(okendoExport),
      importPopConvertExport(popConvertExport),
    ]) {
      const report = formatMigrationReport(result);
      expect(report).toMatch(/^# .+ migration report\n/);
      expect(report).toContain("## Not migrated");
      for (const feature of result.unmappedFeatures) expect(report).toContain(feature);
      expect(scanForSecretsOrPii(report)).toEqual([]);
    }
    expect(formatMigrationReport(importPopConvertExport(popConvertExport))).toContain(
      "| Promo placements | 4 |",
    );
  });
});

describe("currency-aware minor units", () => {
  const rebuyIn = (
    currency: string,
    minimum: number | string,
    amount: number,
    subtotal: number,
  ) => ({
    shop: { currency },
    smartCart: {
      tiers: [
        { type: "free_shipping", minimum, label: "Free shipping" },
        { type: "fixed_amount", minimum: 2 * Number(minimum), label: "Off", amount },
      ],
    },
    dataSources: [
      {
        id: 1,
        name: "Big carts",
        rules: [
          {
            name: "Big",
            conditions: [{ type: "cart_subtotal", operator: "at_least", value: subtotal }],
            output: { type: "products", variantIds: ["gid://shopify/ProductVariant/1"] },
          },
        ],
      },
    ],
  });
  const popIn = (currency: string, threshold: number | string, cartMin: number) => ({
    store: { currency },
    bars: [{ id: "b", message: "Free shipping", freeShipping: { threshold } }],
    popups: [
      {
        id: "p",
        name: "Big cart",
        headline: "Gift",
        triggers: [{ type: "cart_value", min: cartMin }],
        form: { fields: ["email"] },
      },
    ],
  });
  const rebuyAmounts = (result: ImportMigrationResult) => {
    const bar = result.profile.blocks?.[0] as {
      currencyCode: string;
      tiers: Array<{ thresholdCents: number; discountCents?: number }>;
    };
    const condition = result.profile.rulesets?.[0]?.rules[0]?.conditions[0] as {
      minCents: number;
    };
    return {
      currencyCode: bar.currencyCode,
      thresholds: bar.tiers.map((t) => t.thresholdCents),
      discount: bar.tiers[1]?.discountCents,
      subtotalMin: condition.minCents,
    };
  };
  const popAmounts = (result: ImportMigrationResult) => {
    const [bar, popup] = result.profile.promoPlacements as Array<Record<string, unknown>>;
    return {
      currencyCode: bar?.currencyCode,
      freeShipping: bar?.freeShippingThresholdCents,
      cartMin: (popup?.triggers as Array<{ minCents?: number }> | undefined)?.[0]?.minCents,
    };
  };

  it("Rebuy: 0-decimal JPY keeps 5000 JPY as 5000 minor units", () => {
    expect(rebuyAmounts(importRebuyExport(rebuyIn("JPY", 5000, 500, 3000)))).toEqual({
      currencyCode: "JPY",
      thresholds: [5000, 10000],
      discount: 500,
      subtotalMin: 3000,
    });
  });

  it("Rebuy: 3-decimal KWD and BHD scale 12.345 to 12345 minor units", () => {
    for (const currency of ["KWD", "BHD"]) {
      expect(rebuyAmounts(importRebuyExport(rebuyIn(currency, "12.345", 1.5, 7.25)))).toEqual({
        currencyCode: currency,
        thresholds: [12345, 24690],
        discount: 1500,
        subtotalMin: 7250,
      });
    }
  });

  it("Pop Convert: 0-decimal JPY threshold 5000 stays 5000, not 500000", () => {
    expect(popAmounts(importPopConvertExport(popIn("JPY", 5000, 8000)))).toEqual({
      currencyCode: "JPY",
      freeShipping: 5000,
      cartMin: 8000,
    });
  });

  it("Pop Convert: 3-decimal KWD and BHD scale 12.345 to 12345 minor units", () => {
    for (const currency of ["KWD", "BHD"]) {
      expect(popAmounts(importPopConvertExport(popIn(currency, "12.345", 20.5)))).toEqual({
        currencyCode: currency,
        freeShipping: 12345,
        cartMin: 20500,
      });
    }
  });

  it("refuses an unknown currency code instead of guessing two decimals", () => {
    expect(() => importPopConvertExport(popIn("ZZZ", 50, 10))).toThrow(ImportInputError);
    expect(() => importRebuyExport(rebuyIn("QQQ", 50, 5, 10))).toThrow(/unknown ISO-4217/);
  });
});
