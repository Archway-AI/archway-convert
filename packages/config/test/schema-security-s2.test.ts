import { describe, expect, it } from "vitest";
import {
  BlockSchema,
  ExperimentSchema,
  FlowBindingsSchema,
  LandingPageSchema,
  PromoPlacementSchema,
  RulesetSchema,
  SurveySchema,
  parseConvertProfile,
  scanForSecretsOrPii,
} from "../src/schema.ts";
import { makeSampleProfile } from "./support/fixtures.ts";

// Built from code points so the source itself stays ASCII: a literal RTL override reorders the text after it.
const BIDI_OVERRIDE = String.fromCodePoint(0x20_2e);
const LINE_SEPARATOR = String.fromCodePoint(0x20_28);

/** Values that must never survive a display-copy or label field. */
const UNSAFE_COPY = [
  "<script>alert(1)</script>",
  "Where <from>?",
  "a>b",
  "null\u0000byte",
  "esc\u001bsequence",
  `bidi${BIDI_OVERRIDE}override`,
  `line${LINE_SEPARATOR}separator`,
  "   ",
] as const;

function expectCopyFieldRejected(
  parse: (value: unknown) => { success: boolean },
  build: (copy: string) => unknown,
  safe: string,
): void {
  expect(parse(build(safe)).success).toBe(true);
  for (const unsafe of UNSAFE_COPY) {
    expect(parse(build(unsafe)).success, `expected rejection of ${JSON.stringify(unsafe)}`).toBe(
      false,
    );
  }
}

const survey = (overrides: Record<string, unknown> = {}) => ({
  key: "srv_attribution",
  prompt: "How did you hear about us?",
  options: [
    { key: "instagram", label: "Instagram" },
    { key: "podcast", label: "Podcast" },
  ],
  otherLabel: "Other",
  followUpQuestions: [
    {
      parentOptionKey: "instagram",
      prompt: "Which account?",
      options: [{ key: "ads", label: "Ads" }],
    },
  ],
  ...overrides,
});

const block = (overrides: Record<string, unknown>) => ({
  key: "blk_sample",
  surface: "checkout",
  slot: "checkout_after_details",
  ...overrides,
});

const ruleset = (overrides: Record<string, unknown> = {}) => ({
  id: "rs_sample",
  name: "Sample Ruleset",
  rules: [
    {
      id: "r_sample",
      match: "all",
      conditions: [{ type: "cart_subtotal", minCents: 100 }],
      action: { type: "static_variants", variantIds: ["var_1"] },
    },
  ],
  ...overrides,
});

const experiment = (overrides: Record<string, unknown> = {}) => ({
  key: "exp_sample",
  name: "Sample Experiment",
  surface: "thank_you",
  slot: "thank_you_after_details",
  variants: [{ variantKey: "control", weight: 100 }],
  ...overrides,
});

const parseBlock = (value: unknown) => BlockSchema.safeParse(value);
const parseSurvey = (value: unknown) => SurveySchema.safeParse(value);
const parseRuleset = (value: unknown) => RulesetSchema.safeParse(value);

const promoBar = (ctaHref: string) => ({
  key: "promo_sample",
  kind: "promo_bar",
  messages: ["Free delivery"],
  ctaHref,
});

const flowBinding = (entryRoute: string) => ({
  hero: { configuratorFlowKey: "flow_main", entryRoute },
});

const postPurchaseStep = (overrides: Record<string, unknown>) =>
  block({
    surface: "post_purchase",
    blockType: "post_purchase_funnel",
    steps: [{ stepKey: "s_one", heading: "Upgrade?", variantId: "var_1", ...overrides }],
  });

const progressBarTier = (overrides: Record<string, unknown>) =>
  block({
    surface: "cart",
    blockType: "smart_cart_progress_bar",
    currencyCode: "USD",
    tiers: [
      { thresholdCents: 5000, rewardType: "free_shipping", label: "Free shipping", ...overrides },
    ],
  });

const landingPage = (overrides: Record<string, unknown> = {}) => ({
  key: "lp_sample",
  slug: "sample",
  title: "Sample Page",
  cmsDocumentRef: "cms://documents/sample",
  ...overrides,
});

describe("M-3.1 display copy and label fields reject markup and control characters", () => {
  it("guards every SurveySchema copy field", () => {
    expectCopyFieldRejected(
      parseSurvey,
      (c) => survey({ prompt: c }),
      "How did you hear about us?",
    );
    expectCopyFieldRejected(
      parseSurvey,
      (c) =>
        survey({
          options: [
            { key: "instagram", label: c },
            { key: "podcast", label: "Podcast" },
          ],
        }),
      "Instagram",
    );
    expectCopyFieldRejected(parseSurvey, (c) => survey({ otherLabel: c }), "Other");
    expectCopyFieldRejected(
      parseSurvey,
      (c) =>
        survey({
          followUpQuestions: [
            { parentOptionKey: "instagram", prompt: c, options: [{ key: "ads", label: "Ads" }] },
          ],
        }),
      "Which account?",
    );
    expectCopyFieldRejected(
      parseSurvey,
      (c) =>
        survey({
          followUpQuestions: [
            {
              parentOptionKey: "instagram",
              prompt: "Which account?",
              options: [{ key: "ads", label: c }],
            },
          ],
        }),
      "Ads",
    );
  });

  it("guards every BlockSchema copy field", () => {
    expectCopyFieldRejected(
      parseBlock,
      (c) => block({ blockType: "upsell_offer", heading: c, ctaLabel: "Add to order" }),
      "Complete your order",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) => block({ blockType: "upsell_offer", heading: "Complete your order", ctaLabel: c }),
      "Add to order",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) => block({ blockType: "callout_banner", tone: "info", title: c, body: "Free delivery" }),
      "Shipping",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) => block({ blockType: "callout_banner", tone: "info", title: "Shipping", body: c }),
      "Free delivery",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) => block({ blockType: "control_holdout", experimentKey: "exp_sample", label: c }),
      "Holdout control",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) =>
        block({
          surface: "cart",
          blockType: "smart_cart_cross_sell",
          heading: c,
          ctaLabel: "Add",
        }),
      "Pairs well with",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) =>
        block({
          surface: "cart",
          blockType: "smart_cart_addon",
          heading: "Add gift wrap",
          variantId: "var_wrap",
          ctaLabel: c,
        }),
      "Add",
    );
    expectCopyFieldRejected(
      parseBlock,
      (c) =>
        block({
          surface: "cart",
          blockType: "smart_cart_addon",
          heading: "Add gift wrap",
          variantId: "var_wrap",
          description: c,
        }),
      "Keepsake wrapping",
    );
  });

  it("guards PostPurchaseStepSchema heading and subheading", () => {
    expectCopyFieldRejected(parseBlock, (c) => postPurchaseStep({ heading: c }), "Upgrade?");
    expectCopyFieldRejected(
      parseBlock,
      (c) => postPurchaseStep({ subheading: c }),
      "One tap, no re-entry",
    );
  });

  it("guards ProgressBarTierSchema labels", () => {
    expectCopyFieldRejected(parseBlock, (c) => progressBarTier({ label: c }), "Free shipping");
    expectCopyFieldRejected(
      parseBlock,
      (c) => progressBarTier({ completedLabel: c }),
      "Unlocked free shipping",
    );
  });

  it("guards RulesetSchema name, copyOverride values and line_attribute keys", () => {
    expectCopyFieldRejected(parseRuleset, (c) => ruleset({ name: c }), "Sample Ruleset");
    expectCopyFieldRejected(
      parseRuleset,
      (c) =>
        ruleset({
          rules: [
            {
              id: "r_sample",
              match: "all",
              conditions: [{ type: "cart_subtotal", minCents: 100 }],
              action: {
                type: "static_variants",
                variantIds: ["var_1"],
                copyOverride: { heading: c },
              },
            },
          ],
        }),
      "Complete your order",
    );
    expectCopyFieldRejected(
      parseRuleset,
      (c) =>
        ruleset({
          rules: [
            {
              id: "r_sample",
              match: "all",
              conditions: [{ type: "line_attribute", key: c, operator: "exists" }],
              action: { type: "no_products" },
            },
          ],
        }),
      "_gift_wrap",
    );
  });

  it("guards rule names, offer badges and variant upgrade labels", () => {
    const rule = (overrides: Record<string, unknown>, action: Record<string, unknown>) =>
      ruleset({
        rules: [
          {
            id: "r_sample",
            match: "all",
            conditions: [{ type: "cart_subtotal", minCents: 100 }],
            action,
            ...overrides,
          },
        ],
      });
    const staticVariants = { type: "static_variants", variantIds: ["var_1"] };
    expectCopyFieldRejected(parseRuleset, (c) => rule({ name: c }, staticVariants), "Upsell rule");
    expectCopyFieldRejected(
      parseRuleset,
      (c) => rule({}, { ...staticVariants, badge: c }),
      "Best seller",
    );
  });

  it("guards ExperimentSchema and LandingPageSchema display names", () => {
    expectCopyFieldRejected(
      (v) => ExperimentSchema.safeParse(v),
      (c) => experiment({ name: c }),
      "Sample Experiment",
    );
    expectCopyFieldRejected(
      (v) => LandingPageSchema.safeParse(v),
      (c) => landingPage({ title: c }),
      "Sample Page",
    );
  });

  it("keeps the sample profile and its legitimate copy valid", () => {
    expect(parseConvertProfile(makeSampleProfile()).ok).toBe(true);
  });
});

describe("M-4.2 secret and PII scanner covers payment cards and phone numbers", () => {
  it("flags Luhn-valid payment card numbers in any separator form", () => {
    for (const pan of [
      "4111-1111-1111-1111",
      "4111111111111111",
      "5555 5555 5555 4444",
      "card 4111 1111 1111 1111 on file",
      "378282246310005",
    ]) {
      expect(scanForSecretsOrPii(pan), pan).toEqual([
        expect.stringContaining("payment card number"),
      ]);
    }
  });

  it("flags formatted phone numbers", () => {
    for (const phone of [
      "+1 (415) 555-0123",
      "415-555-0123",
      "(415) 555-0123",
      "call me on 415.555.0123 please",
      "+44 20 7946 0958",
    ]) {
      expect(scanForSecretsOrPii(phone), phone).toEqual([expect.stringContaining("phone number")]);
    }
  });

  it("never flags Shopify GIDs, UUIDs, digests, revisions, timestamps or numeric ids", () => {
    for (const benign of [
      "gid://shopify/ProductVariant/44123456789012",
      "gid://shopify/Order/820982911946154508",
      "44123456789012",
      "9007199254740991",
      "123e4567-e89b-12d3-a456-426614174000",
      "11111111-1111-4111-8111-abcdef123456",
      "2026-12-20T10:33:13.000Z",
      "2026-12-20T10:33:13+05:30",
      "2026-12-20",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "cfg_0123456789abcdef",
      "cfg_0000000000000000",
      "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
      "2026-10",
      "1.959963984540054",
    ]) {
      expect(scanForSecretsOrPii(benign), benign).toEqual([]);
    }
  });

  it("still flags phone numbers in prose, punctuation and tel: links", () => {
    for (const phone of [
      "212-555-0199",
      " 212-555-0199 ",
      "Call 212-555-0199",
      "Call us at 212-555-0199.",
      "(212-555-0199)",
      "+1-212-555-0199",
      "+1 (212) 555-0199",
      "(212) 555-0199",
      "212.555.0199",
      "tel:+12125550199",
      "Questions? 212-555-0199, or email us",
    ]) {
      expect(scanForSecretsOrPii(phone), phone).toEqual([expect.stringContaining("phone number")]);
    }
  });

  it("never flags hyphenated merchant SKU or item codes as phone numbers", () => {
    for (const code of [
      "SKU-123-456-7890-BLK",
      "PROD-555-123-4567-XL",
      "ITEM-212-555-0199",
      "212-555-0199-BLK",
      "A1-212-555-0199",
    ]) {
      expect(scanForSecretsOrPii(code), code).toEqual([]);
    }
  });

  it("accepts merchant SKUs with phone-shaped digit runs in cart_contains_sku", () => {
    const profile = makeSampleProfile();
    profile.rulesets[0]!.rules[0]!.conditions = [
      {
        type: "cart_contains_sku",
        operator: "any",
        skus: ["SKU-123-456-7890-BLK", "PROD-555-123-4567-XL"],
      },
    ];
    expect(scanForSecretsOrPii(profile)).toEqual([]);
    expect(parseConvertProfile(profile).ok).toBe(true);
  });

  it("keeps card and phone findings out of a clean profile", () => {
    expect(scanForSecretsOrPii(makeSampleProfile())).toEqual([]);
  });
});

describe("M-5 URL, route and reference validation", () => {
  it("accepts public HTTPS URLs and safe relative paths", () => {
    for (const href of [
      "https://example.org/shop",
      "https://shop.example.co.uk/collections/new",
      "/collections/bestsellers",
      "/share?u=https://example.org",
    ]) {
      expect(PromoPlacementSchema.safeParse(promoBar(href)).success, href).toBe(true);
    }
  });

  it("rejects IP literals, loopback, metadata and private hosts", () => {
    for (const href of [
      "https://127.0.0.1/shop",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/shop",
      "https://192.168.1.1/shop",
      "https://100.64.0.1/shop",
      "https://0.0.0.0/shop",
      "https://2130706433/shop",
      "https://[::1]/shop",
      "https://[fd00::1]/shop",
      "https://[fe80::1]/shop",
      "https://[::ffff:127.0.0.1]/shop",
      "https://localhost/shop",
      "https://shop.local/x",
      "https://shop.internal/x",
      "https://shop.localdomain/x",
      "https://shop.home.arpa/x",
    ]) {
      expect(PromoPlacementSchema.safeParse(promoBar(href)).success, href).toBe(false);
    }
  });

  it("rejects dot-segment traversal in relative promo paths", () => {
    for (const href of [
      "/../etc/passwd",
      "/collections/../../admin",
      "/collections/%2e%2e/admin",
      "/collections/%2E%2E/admin",
      "/..",
    ]) {
      expect(PromoPlacementSchema.safeParse(promoBar(href)).success, href).toBe(false);
    }
  });

  it("rejects unsafe flowBindings entryRoute values", () => {
    expect(FlowBindingsSchema.safeParse(flowBinding("/choose")).success).toBe(true);
    for (const route of [
      "//outside",
      "/start\u0000",
      `/start${BIDI_OVERRIDE}`,
      "/start<script>",
      '/start"quote',
      "/start'quote",
      "/start%2fadmin",
      "/start%2Fadmin",
      "/start\\admin",
      "/../admin",
      "/a/../../admin",
      "/a/%2e%2e/admin",
      "start",
    ]) {
      expect(FlowBindingsSchema.safeParse(flowBinding(route)).success, route).toBe(false);
    }
  });

  it("restricts landing page content refs to safe slugs and known schemes", () => {
    for (const ref of [
      "cms://documents/holiday-gift-guide",
      "mdx://bundles/holiday-hero-v1",
      "collections/studio",
      "studio/tableware",
      "page",
    ]) {
      expect(LandingPageSchema.safeParse(landingPage({ cmsDocumentRef: ref })).success, ref).toBe(
        true,
      );
    }
    for (const ref of [
      "../../etc/passwd",
      "cms://documents/../../admin",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>",
      "https://example.org/doc",
      "cms:\\\\documents\\x",
      "cms://documents/a b",
      "cms://documents/a\u0000b",
      "x".repeat(257),
    ]) {
      expect(LandingPageSchema.safeParse(landingPage({ cmsDocumentRef: ref })).success, ref).toBe(
        false,
      );
      expect(
        LandingPageSchema.safeParse(landingPage({ mdxBlocksRef: ref })).success,
        `mdx:${ref}`,
      ).toBe(false);
    }
  });

  it("applies metafield name validation to survey metafield namespace and keys", () => {
    expect(SurveySchema.safeParse(survey()).success).toBe(true);
    for (const name of ["api_secret", "auth_token", "bad key<", "has\u0000null", " "]) {
      expect(SurveySchema.safeParse(survey({ metafieldNamespace: name })).success, name).toBe(
        false,
      );
      expect(SurveySchema.safeParse(survey({ metafieldKey: name })).success, name).toBe(false);
      expect(
        SurveySchema.safeParse(
          survey({
            followUpQuestions: [
              {
                parentOptionKey: "instagram",
                prompt: "Which account?",
                options: [{ key: "ads", label: "Ads" }],
                metafieldKey: name,
              },
            ],
          }),
        ).success,
        `followUp:${name}`,
      ).toBe(false);
    }
  });
});

describe("M-6 untrusted JSON shape guards", () => {
  it("M-6.1 fails closed on pathological condition nesting instead of throwing", () => {
    let condition: Record<string, unknown> = { type: "cart_subtotal", minCents: 100 };
    for (let i = 0; i < 200; i++) {
      condition = { type: "group", match: "all", conditions: [condition] };
    }
    const profile = makeSampleProfile() as unknown as {
      rulesets: { rules: { conditions: unknown[] }[] }[];
    };
    profile.rulesets[0]!.rules[0]!.conditions = [condition];

    const result = parseConvertProfile(profile);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.some((e) => /nesting/i.test(e))).toBe(true);
  });

  it("M-6.4 rejects prototype-polluting flowBindings keys parsed from JSON", () => {
    for (const key of ["__proto__", "constructor", "prototype", "toString", "valueOf"]) {
      const raw: unknown = JSON.parse(
        `{"hero":{"configuratorFlowKey":"flow_main"},${JSON.stringify(key)}:{"configuratorFlowKey":"flow_main"}}`,
      );
      expect(FlowBindingsSchema.safeParse(raw).success, key).toBe(false);
    }
  });

  it("M-6.4 bounds flowBindings to 50 entries", () => {
    const entries = Object.fromEntries(
      Array.from({ length: 51 }, (_, i) => [`slot_${i}`, { configuratorFlowKey: "flow_main" }]),
    );
    expect(FlowBindingsSchema.safeParse(entries).success).toBe(false);
    delete entries["slot_50"];
    expect(FlowBindingsSchema.safeParse(entries).success).toBe(true);
  });
});
