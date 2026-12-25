import { describe, expect, it } from "vitest";
import {
  canonicalizeProfile,
  computeProfileDigest,
  serializeCanonicalProfile,
} from "../src/canonical.ts";
import { planProfileDiff } from "../src/diff.ts";
import {
  BlockSchema,
  ConditionSchema,
  LandingPageSchema,
  RuleActionSchema,
  SurveyIncentiveSchema,
  SurveySchema,
  generateConvertProfileJsonSchema,
  parseConvertProfile,
} from "../src/schema.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

describe("convert-profile.json schema, canonicalization & diff", () => {
  it("parses a valid profile and generates a valid draft-2020-12 input JSON Schema", () => {
    const parsed = parseConvertProfile(makeSampleProfile());
    expect(parsed.ok).toBe(true);

    const jsonSchema = generateConvertProfileJsonSchema();
    expect(jsonSchema["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(jsonSchema["type"]).toBe("object");
    // Defaulted top-level collections are optional in the input schema.
    expect(jsonSchema["required"]).toEqual(["schemaVersion", "host"]);
  });

  it("bounds every landing-page string below the profile scanner's 8,192-character limit", () => {
    const page = makeSampleProfile().landingPages[0]!;
    expect(LandingPageSchema.safeParse(page).success).toBe(true);
    const long = "x".repeat(8193);
    for (const candidate of [
      { ...page, slug: long },
      { ...page, offerBindings: [{ ...page.offerBindings[0]!, variantId: long }] },
      { ...page, offerBindings: [{ ...page.offerBindings[0]!, sellingPlanId: long }] },
      { ...page, targeting: { utmSources: [long] } },
      { ...page, targeting: { utmCampaigns: [long] } },
      { ...page, targeting: { customerTags: [long] } },
    ]) {
      expect(LandingPageSchema.safeParse(candidate).success).toBe(false);
    }
  });

  it("requires distinct options only for choice questions", () => {
    const base = { key: "experience", prompt: "Tell us about your experience" };
    const option = { key: "one", label: "One" };
    for (const questionType of [undefined, "single_choice", "multi_response"]) {
      for (const options of [undefined, [], [option], [option, option]]) {
        expect(SurveySchema.safeParse({ ...base, questionType, options }).success).toBe(false);
      }
    }
    for (const questionType of ["nps", "date", "open_ended"]) {
      expect(SurveySchema.parse({ ...base, questionType }).options).toEqual([]);
      expect(
        SurveySchema.safeParse({ ...base, questionType, targetCountries: ["USA"] }).success,
      ).toBe(false);
    }
  });

  it("validates scoped conditions, collection bounds, and guardrails", () => {
    const profile = makeSampleProfile();
    const ruleset = profile.rulesets[0]!;
    const rule = ruleset.rules[0]!;
    rule.conditions = [
      { type: "date_window", afterIso: "2026-01-01", beforeIso: "2027-01-01T10:00:00Z" },
      { type: "cart_attribute", key: "finish", operator: "exists" },
      { type: "discount_code", operator: "in", codes: ["WELCOME"] },
      { type: "customer_total_spent", maxCents: 2000 },
      { type: "scoped_cart_subtotal", requiredCollectionId: "seasonal", minCents: 500 },
      { type: "scoped_cart_quantity", requiredTag: "bundle", min: 2 },
    ];
    rule.action = {
      type: "collection_filter",
      collectionId: "seasonal",
      minPriceCents: 100,
      maxPriceCents: 300,
      attributeBinding: {
        mode: "inherit_from_cart",
        requiredKeys: ["finish"],
        sourceStrategy: "trigger_line",
        missingPolicy: "hide",
      },
    };
    ruleset.fallbackAction = { type: "no_products" };
    expect(parseConvertProfile(profile).ok).toBe(true);
    rule.action.minPriceCents = 301;
    expect(parseConvertProfile(profile).ok).toBe(false);
    rule.action.minPriceCents = 100;
    profile.experiments[0]!.guardrails = { minWinProbability: 1.1 };
    expect(parseConvertProfile(profile).ok).toBe(false);
  });

  it("rejects ambiguous tier rewards, duplicate thresholds and incomplete bundle recipes", () => {
    const base = {
      ...makeSampleProfile().blocks[0],
      quantityBreakTiers: [{ minQuantity: 2, percentOff: 10 }],
      cartTransformBundles: [
        {
          type: "lines_merge",
          parentVariantId: "parent",
          title: "Pair",
          components: [{ variantId: "part", quantity: 2 }],
        },
      ],
    };
    expect(BlockSchema.safeParse(base).success).toBe(true);
    for (const invalid of [
      { quantityBreakTiers: [{ minQuantity: 2, percentOff: 10, fixedCentsOff: 5 }] },
      { quantityBreakTiers: [...base.quantityBreakTiers, ...base.quantityBreakTiers] },
      { cartTransformBundles: [{ ...base.cartTransformBundles[0], components: [] }] },
      { flowBindings: { hero: { configuratorFlowKey: "pick", entryRoute: "//outside" } } },
      { attributeBinding: { mode: "inherit_from_cart", optionalKeys: ["private_key"] } },
    ])
      expect(BlockSchema.safeParse({ ...base, ...invalid }).success).toBe(false);
  });

  it("validates strict follow-ups against distinct parent options including enabled Other", () => {
    const survey = makeSampleProfile().surveys[0]!;
    const other = { parentOptionKey: "other", prompt: "Where else?" };
    const friend = {
      parentOptionKey: "friend",
      prompt: "Who recommended us?",
      options: [{ key: "family", label: "Family" }],
    };
    const parsed = SurveySchema.parse({ ...survey, followUpQuestions: [friend, other] });
    expect(parsed.followUpQuestions?.[0]?.allowFreeText).toBe(true);
    for (const invalid of [
      { followUpQuestions: [friend, friend] },
      { followUpQuestions: [{ ...friend, parentOptionKey: "unknown" }] },
      { followUpQuestions: [other], allowOther: false },
      { followUpQuestions: [{ ...friend, extra: true }] },
      { followUpQuestions: [{ ...friend, options: [{ key: "x", label: "X", extra: true }] }] },
      { excludeOrderTags: [""] },
      { excludeOrderTags: ["x".repeat(65)] },
      { excludeOrderTags: Array.from({ length: 51 }, () => "renewal") },
    ]) {
      expect(SurveySchema.safeParse({ ...survey, ...invalid }).success).toBe(false);
    }
  });

  it("preserves legacy digests for empty optional survey lists", () => {
    const profile = makeSampleProfile();
    const before = computeProfileDigest(profile);
    profile.surveys[0]!.excludeOrderTags = [];
    profile.surveys[0]!.followUpQuestions = [];
    profile.surveys[0]!.questionType = "single_choice";
    profile.surveys[0]!.targetCountries = [];
    profile.surveys[0]!.targetProductIds = [];
    profile.experiments[0]!.guardrails = {};
    expect(computeProfileDigest(profile)).toBe(before);
  });

  it("accepts cart exclusions and add-on requirements and rejects empty identifiers", () => {
    const progress = makeSampleProfile().blocks.find(
      (b) => b.blockType === "smart_cart_progress_bar",
    )!;
    const bar = { ...progress, excludedVariantIds: ["v1"], excludedTags: ["gift"] };
    const addon = {
      key: "addon",
      slot: "cart",
      surface: "cart",
      blockType: "smart_cart_addon",
      heading: "Wrap",
      variantId: "v2",
      requiredProductIds: ["p1"],
      requiredVariantIds: ["v1"],
      requiredTags: ["gift"],
      autoRemoveOrphan: true,
    };
    expect(BlockSchema.parse(bar)).toMatchObject(bar);
    expect(BlockSchema.parse(addon)).toMatchObject(addon);
    expect(BlockSchema.safeParse({ ...addon, requiredTags: [""] }).success).toBe(false);
    expect(BlockSchema.safeParse({ ...bar, excludedVariantIds: [""] }).success).toBe(false);
  });

  it("rejects plaintext secrets, Doppler tokens, forbidden LineAttribute keys, and PII", () => {
    const withShopifyToken = makeSampleProfile();
    withShopifyToken.host.secretSlotRef = "shpat_1234567890abcdef1234567890abcdef";
    const r1 = parseConvertProfile(withShopifyToken);
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.errors.some((e) => /secret/i.test(e))).toBe(true);
    }

    const withDopplerToken = makeSampleProfile();
    withDopplerToken.host.secretSlotRef = "dp.st.prod.abcdefghijklmnopqrstuvwxyz012345";
    const rDoppler = parseConvertProfile(withDopplerToken);
    expect(rDoppler.ok).toBe(false);

    const withEmailPii = makeSampleProfile();
    withEmailPii.surveys[0]!.prompt = "Contact jane.doe@example.com for survey help";
    const r2 = parseConvertProfile(withEmailPii);
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.errors.some((e) => /pii|email/i.test(e))).toBe(true);
    }

    const withSecretKey = {
      ...makeSampleProfile(),
      host: {
        ...makeSampleProfile().host,
        accessToken: "not-allowed",
      },
    };
    const r3 = parseConvertProfile(withSecretKey);
    expect(r3.ok).toBe(false);

    const withSecretLineAttr = makeSampleProfile();
    withSecretLineAttr.rulesets[1]!.rules[0]!.action = {
      type: "static_variants",
      variantIds: ["var_gift_wrap"],
      customAttributes: [{ key: "api_secret", value: "some-secret-value" }],
    };
    const r4 = parseConvertProfile(withSecretLineAttr);
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.errors.some((e) => /secret-bearing attribute key/i.test(e))).toBe(true);
    }
  });

  it("enforces PCI surface isolation, cross-reference integrity, and funnel cycle prevention", () => {
    const brokenRef = makeSampleProfile();
    brokenRef.blocks[0] = {
      ...brokenRef.blocks[0]!,
      rulesetKey: "rs_does_not_exist",
    };
    const resRef = parseConvertProfile(brokenRef);
    expect(resRef.ok).toBe(false);
    if (!resRef.ok) {
      expect(resRef.errors.some((e) => e.includes("rs_does_not_exist"))).toBe(true);
    }

    // PCI Checkout surface must NEVER accept a smart_cart_* block.
    const badSurface = makeSampleProfile();
    badSurface.blocks.push({
      key: "blk_illegal_checkout_cart",
      surface: "checkout",
      slot: "before_pay_button",
      blockType: "smart_cart_addon",
      displayOrder: 1,
      enabled: true,
      heading: "Illegal checkout add-on",
      variantId: "var_1",
      defaultEnabled: false,
      customAttributes: [],
    });
    const resSurface = parseConvertProfile(badSurface);
    expect(resSurface.ok).toBe(false);
    if (!resSurface.ok) {
      expect(resSurface.errors.some((e) => /CHECKOUTBLOCKS1/i.test(e))).toBe(true);
    }

    // Post-purchase funnel cycles must be rejected.
    const cyclicFunnel = makeSampleProfile();
    cyclicFunnel.blocks.push({
      key: "blk_pp_cycle",
      surface: "post_purchase",
      slot: "post_purchase_primary",
      blockType: "post_purchase_funnel",
      displayOrder: 1,
      enabled: true,
      steps: [
        {
          stepKey: "step_a",
          heading: "Offer A",
          variantId: "var_1",
          declineNextStepKey: "step_b",
        },
        {
          stepKey: "step_b",
          heading: "Offer B",
          variantId: "var_2",
          declineNextStepKey: "step_a",
        },
      ],
    });
    const resCycle = parseConvertProfile(cyclicFunnel);
    expect(resCycle.ok).toBe(false);
    if (!resCycle.ok) {
      expect(resCycle.errors.some((e) => /cycle/i.test(e))).toBe(true);
    }
  });

  it("produces byte-identical canonical JSON and digests regardless of resource/key ordering", () => {
    const a = makeSampleProfile();
    const b = makeSampleProfile();
    b.rulesets = b.rulesets.toReversed();
    b.blocks = b.blocks.toReversed();
    b.host.scopes = b.host.scopes.toReversed();

    expect(serializeCanonicalProfile(a)).toBe(serializeCanonicalProfile(b));
    expect(computeProfileDigest(a)).toBe(computeProfileDigest(b));
    expect(canonicalizeProfile(a)).toEqual(canonicalizeProfile(b));
  });

  it("computes deterministic dry-run diff plans for no-op, add, update, and remove", () => {
    const current = makeSampleProfile();

    const noOp = planProfileDiff(current, makeSampleProfile());
    expect(noOp.valid).toBe(true);
    expect(noOp.hasChanges).toBe(false);
    expect(noOp.summary.added).toBe(0);
    expect(noOp.summary.updated).toBe(0);
    expect(noOp.summary.removed).toBe(0);

    const desired = makeSampleProfile();
    desired.landingPages = [];
    desired.surveys[0]!.prompt = "Where did you discover us?";
    desired.blocks.push({
      key: "blk_checkout_guarantee",
      surface: "checkout",
      slot: "before_pay_button",
      blockType: "callout_banner",
      displayOrder: 1,
      enabled: true,
      tone: "success",
      title: "30-Day Happiness Guarantee",
      body: "Love your order or we will make it right.",
    });

    const plan = planProfileDiff(current, desired);
    expect(plan.valid).toBe(true);
    expect(plan.hasChanges).toBe(true);
    expect(plan.summary.added).toBe(1);
    expect(plan.summary.updated).toBe(1);
    expect(plan.summary.removed).toBe(1);
    expect(plan.changes.map((c) => `${c.domain}:${c.key}:${c.action}`)).toEqual([
      "blocks:blk_checkout_guarantee:add",
      "landingPages:lp_holiday_gift:remove",
      "surveys:srv_hdyhau:update",
    ]);
  });

  it("reports before and after values for updated fields only", () => {
    const current = makeSampleProfile();
    const desired = makeSampleProfile();
    desired.landingPages = [];
    desired.host.shopDomain = "renamed.myshopify.com";
    desired.surveys[0]!.prompt = "Where did you discover us?";
    desired.surveys[0]!.enabled = !current.surveys[0]!.enabled;
    desired.surveys[0]!.otherLabel = "Elsewhere";

    const { changes } = planProfileDiff(current, desired);
    const change = (domain: string) => changes.find((c) => c.domain === domain)!;
    expect(change("landingPages")).toEqual({
      domain: "landingPages",
      action: "remove",
      key: "lp_holiday_gift",
    });
    expect(change("host").fieldChanges).toEqual([
      {
        field: "shopDomain",
        before: current.host.shopDomain,
        after: "renamed.myshopify.com",
      },
    ]);
    const survey = change("surveys");
    expect(survey.fieldChanges).toEqual([
      {
        field: "enabled",
        before: current.surveys[0]!.enabled,
        after: !current.surveys[0]!.enabled,
      },
      { field: "otherLabel", before: current.surveys[0]!.otherLabel, after: "Elsewhere" },
      {
        field: "prompt",
        before: current.surveys[0]!.prompt,
        after: "Where did you discover us?",
      },
    ]);
    expect(survey.changedFields).toEqual(survey.fieldChanges!.map((c) => c.field));
  });

  it("rejects landing pages referencing an experiment on a non-landing-page surface", () => {
    const invalid = makeSampleProfile();
    invalid.landingPages[0]!.experimentKey = invalid.experiments[0]!.key;
    const result = parseConvertProfile(invalid);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes('non-landing-page surface "thank_you"'))).toBe(
        true,
      );
    }
  });
});

describe("storewide placements and survey incentives", () => {
  const bar = {
    kind: "promo_bar",
    key: "shipping",
    messages: ["Free shipping"],
    countdown: { mode: "evergreen", durationSeconds: 300 },
  };
  const leadCapture = {
    channels: ["email", "sms"],
    consentRequired: true,
    consentText: "Subscribe",
    campaignsWebhookSlotRef: "slot:campaigns",
  };
  const overlay = {
    kind: "promo_overlay",
    key: "newsletter",
    heading: "Updates",
    triggers: [{ type: "exit_intent" }],
    leadCapture,
    experimentKey: "exp_ty_monetize",
  };
  const profile = makeSampleProfile();
  it("preserves legacy digests and sorts placements by key without sorting messages", () => {
    expect(computeProfileDigest({ ...profile, promoPlacements: [] })).toBe(
      computeProfileDigest(profile),
    );
    const parsed = parseConvertProfile({ ...profile, promoPlacements: [bar, overlay] });
    if (!parsed.ok) throw new Error(parsed.errors.join());
    const canonical = canonicalizeProfile(parsed.value);
    expect(canonical.promoPlacements?.map((p) => [p.key, p.enabled])).toEqual([
      ["newsletter", true],
      ["shipping", true],
    ]);
    expect(
      planProfileDiff(profile, canonical).changes.filter((c) => c.domain === "promoPlacements"),
    ).toEqual(
      ["newsletter", "shipping"].map((key) => ({ domain: "promoPlacements", action: "add", key })),
    );
  });
  it.each([
    "//redirect",
    "/\\redirect",
    "/%0a",
    "https://user@invalid.test",
    "http://invalid.test",
    "javascript:void(0)",
  ])("rejects unsafe href %s", (ctaHref) => {
    expect(parseConvertProfile({ ...profile, promoPlacements: [{ ...bar, ctaHref }] }).ok).toBe(
      false,
    );
  });
  it("rejects duplicate keys, broken references, unsafe consent, secrets and PII", () => {
    for (const promoPlacements of [
      [bar, bar],
      [{ ...overlay, experimentKey: "unknown" }],
      [{ ...bar, targeting: { pathPrefixes: ["//redirect"] } }],
      ...[
        { channels: ["sms", "sms"] },
        { consentRequired: false },
        { campaignsWebhookSlotRef: "https://invalid.test" },
        { consentText: "user@example.test" },
      ].map((change) => [{ ...overlay, leadCapture: { ...leadCapture, ...change } }]),
    ]) {
      expect(parseConvertProfile({ ...profile, promoPlacements }).ok).toBe(false);
    }
  });
  it("validates Lane 2 fields, copy and coupon values", () => {
    const fields = { namespace: "catalog", key: "related" };
    expect(
      ConditionSchema.safeParse({ type: "product_metafield", ...fields, operator: "exists" })
        .success,
    ).toBe(true);
    expect(ConditionSchema.safeParse({ type: "inventory_level", min: 3, max: 2 }).success).toBe(
      false,
    );
    const action = {
      type: "metafield_references",
      ...fields,
      copyOverride: { heading: "Related" },
    };
    expect(RuleActionSchema.safeParse(action).success).toBe(true);
    expect(RuleActionSchema.safeParse({ ...action, key: " " }).success).toBe(false);
    for (const heading of ["", "<tag>", "a\u202e", "a\u200b", "a\n", "a".repeat(201)])
      expect(RuleActionSchema.safeParse({ ...action, copyOverride: { heading } }).success).toBe(
        false,
      );
    expect(SurveyIncentiveSchema.parse({ couponCode: " SAVE " }).couponCode).toBe("SAVE");
    for (const couponCode of [" ", "\nSAVE", "x".repeat(65)])
      expect(SurveyIncentiveSchema.safeParse({ couponCode }).success).toBe(false);

    const withCompleted = makeSampleProfile();
    withCompleted.promoPlacements = [
      {
        key: "bar_ship",
        kind: "promo_bar",
        enabled: true,
        messages: ["Add {remaining} for free shipping"],
        completedMessage: "Free shipping unlocked!",
        freeShippingThresholdCents: 6500,
        currencyCode: "USD",
      },
    ];
    expect(parseConvertProfile(withCompleted).ok).toBe(true);

    const piiCompleted = structuredClone(withCompleted);
    if (piiCompleted.promoPlacements?.[0]?.kind === "promo_bar") {
      piiCompleted.promoPlacements[0].completedMessage = "Email buyer@example.com for shipping";
    }
    expect(parseConvertProfile(piiCompleted).ok).toBe(false);
  });
});

describe("cart transform bundle currency (H-1)", () => {
  const addon = (
    extra: Record<string, unknown>,
    bundle: Record<string, unknown>,
    key = "addon",
  ) => ({
    key,
    surface: "cart",
    slot: "cart_items",
    blockType: "smart_cart_addon",
    heading: "Add on",
    variantId: "gid://shopify/ProductVariant/9",
    cartTransformBundles: [bundle],
    ...extra,
  });
  const merge = {
    type: "lines_merge",
    parentVariantId: "gid://shopify/ProductVariant/100",
    title: "Set",
    components: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 2 }],
  };
  const expand = {
    type: "line_expand",
    parentVariantId: "gid://shopify/ProductVariant/100",
    components: [
      { merchandiseId: "gid://shopify/ProductVariant/1", quantity: 1, fixedUnitPriceCents: 100 },
      { merchandiseId: "gid://shopify/ProductVariant/2", quantity: 1, weightBps: 10000 },
    ],
  };
  const profileWith = (...blocks: unknown[]) => {
    const base = makeSampleProfile();
    return { ...base, blocks: [...base.blocks, ...blocks] };
  };

  it("requires a currencyCode on a block whose bundles carry minor-unit amounts", () => {
    for (const bundle of [{ ...merge, fixedBundlePriceCents: 500 }, expand]) {
      const missing = parseConvertProfile(profileWith(addon({}, bundle)));
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.errors.join("\n")).toMatch(/currencyCode/);
      expect(parseConvertProfile(profileWith(addon({ currencyCode: "USD" }, bundle))).ok).toBe(
        true,
      );
    }
    expect(parseConvertProfile(profileWith(addon({}, { ...merge, discountPercent: 10 }))).ok).toBe(
      true,
    );
  });

  it("refuses enabled transform blocks in different currencies sharing the one Cart Transform", () => {
    const usd = addon({ currencyCode: "USD" }, { ...merge, fixedBundlePriceCents: 500 }, "a");
    const eur = addon({ currencyCode: "EUR" }, { ...merge, discountPercent: 10 }, "b");
    const conflict = parseConvertProfile(profileWith(usd, eur));
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.errors.join("\n")).toMatch(/currenc/);
    expect(parseConvertProfile(profileWith(usd, { ...eur, enabled: false })).ok).toBe(true);
  });

  it("ignores the currencyCode of an enabled block whose bundle list is empty", () => {
    const usd = addon({ currencyCode: "USD" }, { ...merge, fixedBundlePriceCents: 500 }, "a");
    const empty = { ...addon({ currencyCode: "EUR" }, merge, "b"), cartTransformBundles: [] };
    const parsed = parseConvertProfile(profileWith(usd, empty));
    expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("\n")).toBe(true);
  });

  it("rejects cartTransformBundles and currencyCode on post-purchase steps, which no Cart Transform runs on", () => {
    const funnel = (step: Record<string, unknown>) => ({
      key: "pp_funnel",
      surface: "post_purchase",
      slot: "post_purchase_offer",
      blockType: "post_purchase_funnel",
      steps: [
        {
          stepKey: "pp_step",
          heading: "One more",
          variantId: "gid://shopify/ProductVariant/7",
          ...step,
        },
      ],
    });
    expect(parseConvertProfile(profileWith(funnel({}))).ok).toBe(true);
    for (const step of [
      { cartTransformBundles: [{ ...merge, discountPercent: 10 }] },
      { cartTransformBundles: [expand], currencyCode: "USD" },
      { currencyCode: "USD" },
    ]) {
      const parsed = parseConvertProfile(profileWith(funnel(step)));
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.errors.join("\n")).toMatch(/cartTransformBundles|currencyCode/);
    }
  });
});

describe("upsell_offer one_click_order_amend mode", () => {
  const thankYouUpsell = (extra: Record<string, unknown> = {}) => ({
    key: "blk_thank_you_one_click",
    surface: "thank_you",
    slot: "thank_you_after_details",
    blockType: "upsell_offer",
    displayOrder: 1,
    enabled: true,
    heading: "Add a travel pouch?",
    variantIds: ["gid://shopify/ProductVariant/101"],
    maxItems: 3,
    ctaLabel: "Add in one click",
    ...extra,
  });

  it("allows one_click_order_amend only on thank_you and rejects it on checkout and order_status", () => {
    expect(BlockSchema.safeParse(thankYouUpsell({ mode: "one_click_order_amend" })).success).toBe(
      true,
    );
    expect(BlockSchema.safeParse(thankYouUpsell({ mode: "new_checkout" })).success).toBe(true);
    expect(BlockSchema.safeParse(thankYouUpsell({ mode: "instant" })).success).toBe(false);

    for (const surface of ["checkout", "order_status"] as const) {
      const oneClick = thankYouUpsell({
        surface,
        slot: "after_items",
        mode: "one_click_order_amend",
      });
      expect(BlockSchema.safeParse(oneClick).success).toBe(false);
      const profile = makeSampleProfile();
      profile.blocks.push(oneClick as never);
      const res = parseConvertProfile(profile);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.join("\n")).toMatch(/one_click_order_amend|thank_you/);

      expect(
        BlockSchema.safeParse(
          thankYouUpsell({ surface, slot: "after_items", mode: "new_checkout" }),
        ).success,
      ).toBe(true);
    }
  });

  it("canonicalizes default new_checkout mode to preserve legacy digests and diffs one_click_order_amend", () => {
    const base = makeSampleProfile();
    base.blocks.push(thankYouUpsell() as never);
    const explicitDefault = makeSampleProfile();
    explicitDefault.blocks.push(thankYouUpsell({ mode: "new_checkout" }) as never);
    const oneClick = makeSampleProfile();
    oneClick.blocks.push(thankYouUpsell({ mode: "one_click_order_amend" }) as never);

    expect(parseConvertProfile(oneClick).ok).toBe(true);
    expect(computeProfileDigest(explicitDefault)).toBe(computeProfileDigest(base));
    expect(computeProfileDigest(oneClick)).not.toBe(computeProfileDigest(base));

    const diff = planProfileDiff(base, oneClick);
    expect(diff.valid).toBe(true);
    expect(diff.hasChanges).toBe(true);
    expect(diff.changes).toContainEqual(
      expect.objectContaining({
        domain: "blocks",
        key: "blk_thank_you_one_click",
        action: "update",
        changedFields: ["mode"],
      }),
    );
  });
});

describe("Promo styling, rotating bars, teaser pill, and 2-step lead capture", () => {
  it("validates PromoStyleSchema, rotationSeconds, teaserLabel, and twoStepCapture", async () => {
    const { PromoPlacementSchema } = await import("../src/index.ts");
    const validBar = PromoPlacementSchema.safeParse({
      key: "bar_styled",
      kind: "promo_bar",
      enabled: true,
      messages: ["Free shipping over $50", "New arrivals just dropped"],
      rotationSeconds: 6,
      style: {
        bgColor: "#1c1917",
        textColor: "#fff",
        accentColor: "#d97706",
        accentTextColor: "#ffffff",
        borderRadiusPx: 8,
        imageUrl: "https://cdn.shopify.com/s/files/1/banner.png",
      },
    });
    expect(validBar.success).toBe(true);

    const validOverlay = PromoPlacementSchema.safeParse({
      key: "overlay_two_step",
      kind: "promo_overlay",
      enabled: true,
      heading: "Unlock 15% Off",
      teaserLabel: "Get 15% off",
      twoStepCapture: true,
      triggers: [{ type: "exit_intent" }],
      style: {
        bgColor: "#fafaf9",
        textColor: "#111827",
        accentColor: "#0f766e",
        accentTextColor: "#ffffff",
        borderRadiusPx: 16,
        imageUrl: "https://cdn.shopify.com/s/files/1/hero.jpg",
      },
      leadCapture: {
        channels: ["email", "sms"],
        consentRequired: true,
        consentText: "I agree to receive email and SMS updates.",
      },
    });
    expect(validOverlay.success).toBe(true);

    // Invalid hex colors, out-of-bounds radius/rotation, unsafe imageUrl, overlong teaserLabel
    for (const badStyle of [
      { bgColor: "red" },
      { bgColor: "#1234" },
      { bgColor: "#12345g" },
      { borderRadiusPx: -1 },
      { borderRadiusPx: 33 },
      { borderRadiusPx: 4.5 },
      { imageUrl: "/relative/path.png" },
      { imageUrl: "http://cdn.example.com/a.png" },
      { imageUrl: "https://localhost/a.png" },
      { imageUrl: "https://user:pass@cdn.example.com/a.png" },
      { unknownKey: "#fff" },
    ]) {
      expect(
        PromoPlacementSchema.safeParse({
          key: "bar_bad_style",
          kind: "promo_bar",
          messages: ["Hi"],
          style: badStyle,
        }).success,
        JSON.stringify(badStyle),
      ).toBe(false);
    }

    for (const badRotation of [2, 61, 4.5]) {
      expect(
        PromoPlacementSchema.safeParse({
          key: "bar_bad_rot",
          kind: "promo_bar",
          messages: ["Hi"],
          rotationSeconds: badRotation,
        }).success,
      ).toBe(false);
    }

    for (const badTeaser of ["", "   ", "a".repeat(41), "<b>10% off</b>"]) {
      expect(
        PromoPlacementSchema.safeParse({
          key: "overlay_bad_teaser",
          kind: "promo_overlay",
          heading: "Hi",
          teaserLabel: badTeaser,
          triggers: [{ type: "exit_intent" }],
        }).success,
      ).toBe(false);
    }
  });
});
