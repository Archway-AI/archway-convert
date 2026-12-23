import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { computeProfileDigest } from "../src/canonical.ts";
import { validateConvertConfigV1 } from "../src/envelope-v1.ts";
import { parseConvertOverlay, planOverlayMatrix, resolveProfileOverlay } from "../src/overlays.ts";
import { parseConvertProfile, type ConvertProfile } from "../src/schema.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(resolve(ROOT, path), "utf8")) as Record<string, unknown>;

const BASE = readJson("examples/merchant-pilot.convert-profile.json");
const US = readJson("agent-pack/convert/overlays/us-production.example.json");
const CA = readJson("agent-pack/convert/overlays/ca-production.example.json");
const COMMERCE = readJson("agent-pack/convert/overlays/commerce-migration.example.json");

function compile(overlay: unknown, base: unknown = BASE) {
  const result = resolveProfileOverlay(base, overlay);
  if (!result.ok) throw new Error(result.errors.join("\n"));
  return result;
}

const progressBar = (profile: ConvertProfile) => {
  const block = profile.blocks.find((b) => b.key === "blk_cart_free_shipping_bar");
  if (block?.blockType !== "smart_cart_progress_bar") throw new Error("missing progress bar");
  return block;
};

/** The pilot plus a promo bar and a targeted survey, so currency and country rewrites have targets. */
function richBase(): Record<string, unknown> {
  const base = structuredClone(BASE) as Record<string, unknown> & {
    surveys: Array<Record<string, unknown>>;
  };
  base["promoPlacements"] = [
    {
      key: "promo_free_shipping",
      kind: "promo_bar",
      messages: ["Free shipping over $50"],
      freeShippingThresholdCents: 5000,
      currencyCode: "USD",
      targeting: { countries: ["US"] },
    },
  ];
  base.surveys[0]!["targetCountries"] = ["US"];
  return base;
}

/** The pilot's non-threshold minor-unit amounts, replaced so currency tests isolate the check under test. */
const UPGRADE_DELTA =
  "rulesets:rs_checkout_hardcover_upgrade/rules/r_upgrade_softcover_book/action/upgrades/0/priceDeltaCents";
const COPURCHASE_MIN =
  "rulesets:rs_thank_you_monetize/rules/r_personalized_copurchase/conditions/1/minCents";
const PILOT_MONEY = { [UPGRADE_DELTA]: 1300, [COPURCHASE_MIN]: 3500 };
/** CAD replacements for the pilot progress bar's USD tiers, which any currency change must replace. */
const CAD_BAR = { blk_cart_free_shipping_bar: { tierThresholdsCents: [6500, 11500, 16000] } };

const matrixTargets = () => [
  { storeKey: "us", overlay: US },
  { storeKey: "ca", overlay: CA },
  { storeKey: "commerce", overlay: COMMERCE },
  { storeKey: "pilot", overlay: { overlayKey: "noop" }, currentProfile: BASE },
];

const errorsOf = (overlay: unknown, base: unknown = BASE): readonly string[] => {
  const result = resolveProfileOverlay(base, overlay);
  if (result.ok) throw new Error("expected refusal");
  return result.errors;
};

describe("example overlays", () => {
  it.each([
    ["us-production", US],
    ["ca-production", CA],
    ["commerce-migration", COMMERCE],
  ])("%s parses strictly and compiles against the pilot profile", (key, overlay) => {
    expect(parseConvertOverlay(overlay).ok).toBe(true);
    const result = compile(overlay);
    expect(result.overlayKey).toBe(key);
    expect(parseConvertProfile(result.profile).ok).toBe(true);
    const envelope = validateConvertConfigV1(result.envelopeV1);
    expect(envelope.valid ? [] : envelope.errors).toEqual([]);
    expect(envelope.valid && envelope.content_sha256).toBe(result.envelopeV1.content_sha256);
    expect(result.digest).toBe(computeProfileDigest(result.profile));
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("CA rewrites currency, thresholds, tier copy, targeting and flags", () => {
    const { profile } = compile(CA);
    const bar = progressBar(profile);
    expect(bar.currencyCode).toBe("CAD");
    expect(bar.tiers.map((t) => [t.thresholdCents, t.label])).toEqual([
      [6500, "Free Canada Shipping"],
      [11500, "10% Off 2+ Books"],
      [16000, "Free Keepsake Bookmark"],
    ]);
    expect(bar.tiers[0]!.completedLabel).toBe("Free Canada Shipping unlocked");
    expect(profile.landingPages[0]!.targeting.countries).toEqual(["CA"]);
    expect(profile.blocks.find((b) => b.key === "blk_cart_gift_wrap_addon")?.enabled).toBe(false);
    expect(profile.rulesets.find((r) => r.id === "rs_cart_gift_wrap")?.enabled).toBe(false);
    expect(profile.host).toMatchObject({
      adapter: "shopify",
      shopDomain: "pilot-storybook-ca.myshopify.com",
      shopId: "100000102",
      secretSlotRef: "doppler:client-pilot-example/prd_ca:SHOPIFY_ADMIN_TOKEN",
    });
  });

  it("does not mutate the base profile or the overlay", () => {
    const base = structuredClone(BASE);
    const overlay = structuredClone(CA);
    compile(overlay, base);
    expect(base).toEqual(BASE);
    expect(overlay).toEqual(CA);
  });
});

describe("planOverlayMatrix", () => {
  it("compiles a US/CA/Commerce matrix and plans each store's diff", () => {
    const matrix = planOverlayMatrix(BASE, matrixTargets());
    expect(matrix.ok).toBe(true);
    expect(matrix.summary).toEqual({ stores: 4, compiled: 4, failed: 0, withChanges: 3 });
    expect(matrix.entries.map((e) => e.storeKey)).toEqual(["ca", "commerce", "pilot", "us"]);
    const byStore = new Map(matrix.entries.map((e) => [e.storeKey, e]));
    const ca = byStore.get("ca")!;
    const pilot = byStore.get("pilot")!;
    if (!ca.ok || !pilot.ok) throw new Error("expected compiled entries");
    expect(ca.plan.currentDigest).toBeNull();
    expect(ca.plan.changes.every((c) => c.action === "add")).toBe(true);
    expect(pilot.plan.hasChanges).toBe(false);
    expect(pilot.digest).toBe(matrix.baseDigest);
    expect(new Set(matrix.entries.map((e) => e.ok && e.digest)).size).toBe(4);
  });

  it("plans a CA promotion against the current US profile", () => {
    const us = compile(US).profile;
    const matrix = planOverlayMatrix(BASE, [{ storeKey: "ca", overlay: CA, currentProfile: us }]);
    const [entry] = matrix.entries;
    if (!entry?.ok) throw new Error("expected compiled entry");
    const updated = entry.plan.changes.map((c) => `${c.domain}:${c.key}`);
    expect(updated).toEqual([
      "blocks:blk_cart_free_shipping_bar",
      "blocks:blk_cart_gift_wrap_addon",
      "host:host",
      "landingPages:lp_personalized_storybook_gift",
      "rulesets:rs_cart_gift_wrap",
      "rulesets:rs_checkout_hardcover_upgrade",
      "rulesets:rs_thank_you_monetize",
      "surveys:srv_post_purchase_attribution",
    ]);
    expect(entry.plan.changes.find((c) => c.domain === "host")?.changedFields).toEqual([
      "secretSlotRef",
      "shopDomain",
      "shopId",
      "webhookSecretSlotRef",
    ]);
  });

  it("is deterministic regardless of target order", () => {
    const a = planOverlayMatrix(BASE, matrixTargets());
    const b = planOverlayMatrix(BASE, matrixTargets().toReversed());
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  });

  it("reports per-store failures without hiding the stores that compiled", () => {
    const matrix = planOverlayMatrix(BASE, [
      { storeKey: "us", overlay: US },
      { storeKey: "eu", overlay: { overlayKey: "eu", enableFlags: { blk_missing: true } } },
    ]);
    expect(matrix.ok).toBe(false);
    expect(matrix.summary).toMatchObject({ compiled: 1, failed: 1 });
    const eu = matrix.entries.find((e) => e.storeKey === "eu");
    expect(eu?.ok === false && eu.errors).toEqual([
      '$overlay.enableFlags.blk_missing: unknown target key "blk_missing"',
    ]);
  });

  it("refuses duplicate or malformed store keys and an invalid base", () => {
    expect(
      planOverlayMatrix(BASE, [
        { storeKey: "us", overlay: US },
        { storeKey: "us", overlay: CA },
      ]).errors,
    ).toEqual(['storeKey "us": duplicate store']);
    expect(planOverlayMatrix(BASE, [{ storeKey: "US!", overlay: US }]).ok).toBe(false);
    const bad = planOverlayMatrix({ ...BASE, schemaVersion: "0.9" }, [
      { storeKey: "us", overlay: US },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.errors[0]).toMatch(/^base: /);
  });
});

describe("determinism", () => {
  it("produces identical digests and envelopes across runs and key orders", () => {
    const a = compile(CA);
    const reordered = Object.fromEntries(Object.entries(structuredClone(CA)).toReversed());
    const shuffledBase = Object.fromEntries(Object.entries(structuredClone(BASE)).toReversed());
    const b = compile(reordered, shuffledBase);
    expect(b.digest).toBe(a.digest);
    expect(JSON.stringify(b.envelopeV1)).toBe(JSON.stringify(a.envelopeV1));
  });

  it("an empty overlay compiles to the base digest", () => {
    const base = parseConvertProfile(BASE);
    if (!base.ok) throw new Error("base invalid");
    expect(compile({ overlayKey: "noop" }).digest).toBe(computeProfileDigest(base.value));
  });
});

describe("currency and targeting", () => {
  it("rewrites progress bar, promo bar and Cart Transform currencies together", () => {
    const base = richBase() as { blocks: Array<Record<string, unknown>> };
    const crossSell = base.blocks.find((b) => b["key"] === "blk_cart_cross_sell")!;
    crossSell["currencyCode"] = "USD";
    crossSell["cartTransformBundles"] = [
      {
        type: "lines_merge",
        parentVariantId: "gid://shopify/ProductVariant/1000000020",
        title: "Story Pair",
        components: [{ variantId: "gid://shopify/ProductVariant/1000000021", quantity: 2 }],
        fixedBundlePriceCents: 3900,
      },
    ];
    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: {
          ...CAD_BAR,
          promo_free_shipping: { freeShippingThresholdCents: 6500 },
        },
        cartTransformPriceOverrides: { blk_cart_cross_sell: [{ fixedBundlePriceCents: 5200 }] },
      },
      base,
    );
    expect(progressBar(profile).currencyCode).toBe("CAD");
    expect(profile.blocks.find((b) => b.key === "blk_cart_cross_sell")).toMatchObject({
      currencyCode: "CAD",
      cartTransformBundles: [{ fixedBundlePriceCents: 5200 }],
    });
    expect(profile.promoPlacements?.[0]).toMatchObject({
      currencyCode: "CAD",
      freeShippingThresholdCents: 6500,
    });
  });

  it("refuses a same-precision USD -> CAD switch that would carry USD bar and promo thresholds", () => {
    const errors = errorsOf(
      { overlayKey: "ca", currencyCode: "CAD", monetaryOverrides: PILOT_MONEY },
      richBase(),
    );
    expect(errors).toEqual([
      '$overlay.currencyCode: USD -> CAD would carry thresholds across currencies; set thresholdOverrides for block "blk_cart_free_shipping_bar" with tierThresholdsCents covering every tier',
      '$overlay.currencyCode: USD -> CAD would carry thresholds across currencies; set thresholdOverrides for promo "promo_free_shipping"',
    ]);
    // A shipping-only override does not replace a multi-tier bar's other USD tiers.
    expect(
      errorsOf(
        {
          overlayKey: "ca",
          currencyCode: "CAD",
          monetaryOverrides: PILOT_MONEY,
          thresholdOverrides: {
            blk_cart_free_shipping_bar: { freeShippingThresholdCents: 6500 },
            promo_free_shipping: { freeShippingThresholdCents: 6500 },
          },
        },
        richBase(),
      ),
    ).toEqual([errors[0]]);
  });

  it("rewrites both USD thresholds to explicit CAD values on a USD -> CAD switch", () => {
    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: {
          ...CAD_BAR,
          promo_free_shipping: { freeShippingThresholdCents: 6500 },
        },
      },
      richBase(),
    );
    expect(progressBar(profile)).toMatchObject({ currencyCode: "CAD" });
    expect(progressBar(profile).tiers.map((t) => t.thresholdCents)).toEqual([6500, 11500, 16000]);
    expect(profile.promoPlacements?.[0]).toMatchObject({
      currencyCode: "CAD",
      freeShippingThresholdCents: 6500,
    });
  });

  it("carries a zero promo threshold across a currency switch without an override", () => {
    const base = richBase() as { promoPlacements: Array<Record<string, unknown>> };
    base.promoPlacements[0]!["freeShippingThresholdCents"] = 0;
    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: CAD_BAR,
      },
      base,
    );
    expect(profile.promoPlacements?.[0]).toMatchObject({
      currencyCode: "CAD",
      freeShippingThresholdCents: 0,
    });
  });

  it("refuses a currency whose minor units differ unless thresholds are overridden", () => {
    const result = resolveProfileOverlay(BASE, {
      overlayKey: "jp",
      currencyCode: "JPY",
      monetaryOverrides: PILOT_MONEY,
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.join("\n")).toMatch(
      /USD -> JPY changes minor-unit digits; set thresholdOverrides for block "blk_cart_free_shipping_bar"/,
    );
    const fixed = compile({
      overlayKey: "jp",
      currencyCode: "JPY",
      monetaryOverrides: PILOT_MONEY,
      thresholdOverrides: {
        blk_cart_free_shipping_bar: { tierThresholdsCents: [6000, 10000, 15000] },
      },
    });
    expect(progressBar(fixed.profile).tiers.map((t) => t.thresholdCents)).toEqual([
      6000, 10000, 15000,
    ]);
  });

  it("refuses a shipping-only override on a digit-changing switch: every tier threshold must be replaced", () => {
    const errors = errorsOf({
      overlayKey: "jp",
      currencyCode: "JPY",
      monetaryOverrides: PILOT_MONEY,
      thresholdOverrides: { blk_cart_free_shipping_bar: { freeShippingThresholdCents: 6000 } },
    });
    expect(errors).toEqual([
      '$overlay.currencyCode: USD -> JPY changes minor-unit digits; set thresholdOverrides for block "blk_cart_free_shipping_bar" with tierThresholdsCents covering every tier',
    ]);
  });

  it("accepts a shipping-only override on a single-tier bar, since it replaces every tier", () => {
    const base = structuredClone(BASE) as { blocks: Array<Record<string, unknown>> };
    const bar = base.blocks.find((b) => b["key"] === "blk_cart_free_shipping_bar")!;
    bar["tiers"] = [(bar["tiers"] as unknown[])[0]];
    const { profile } = compile(
      {
        overlayKey: "jp",
        currencyCode: "JPY",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: { blk_cart_free_shipping_bar: { freeShippingThresholdCents: 6000 } },
      },
      base,
    );
    expect(progressBar(profile).tiers.map((t) => t.thresholdCents)).toEqual([6000]);
  });

  /** The pilot with its percent tier swapped for a $5 fixed_discount tier. */
  function fixedDiscountBase(): Record<string, unknown> {
    const base = structuredClone(BASE) as { blocks: Array<Record<string, unknown>> };
    const bar = base.blocks.find((b) => b["key"] === "blk_cart_free_shipping_bar")!;
    const tiers = bar["tiers"] as Array<Record<string, unknown>>;
    tiers[1] = {
      thresholdCents: tiers[1]!["thresholdCents"],
      rewardType: "fixed_discount",
      discountCents: 500,
      label: "$5 Off",
    };
    return base;
  }

  it("refuses carrying fixed_discount amounts across any currency change unless tierDiscountCents is set", () => {
    const errors = errorsOf(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: CAD_BAR,
      },
      fixedDiscountBase(),
    );
    expect(errors).toEqual([
      '$overlay.currencyCode: USD -> CAD would carry fixed_discount amounts across currencies; set thresholdOverrides for block "blk_cart_free_shipping_bar" with tierDiscountCents',
    ]);
    const jp = errorsOf(
      {
        overlayKey: "jp",
        currencyCode: "JPY",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: {
          blk_cart_free_shipping_bar: { tierThresholdsCents: [6000, 10000, 15000] },
        },
      },
      fixedDiscountBase(),
    );
    expect(jp.join("\n")).toMatch(/USD -> JPY would carry fixed_discount amounts/);
    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: {
          blk_cart_free_shipping_bar: {
            ...CAD_BAR.blk_cart_free_shipping_bar,
            tierDiscountCents: [700],
          },
        },
      },
      fixedDiscountBase(),
    );
    expect(progressBar(profile).tiers.map((t) => t.discountCents)).toEqual([
      undefined,
      700,
      undefined,
    ]);
    expect(compile({ overlayKey: "us", currencyCode: "USD" }, fixedDiscountBase()).ok).toBe(true);
  });

  it("refuses tierDiscountCents whose count does not match the fixed_discount tiers", () => {
    expect(
      errorsOf({
        overlayKey: "x",
        thresholdOverrides: { blk_cart_free_shipping_bar: { tierDiscountCents: [700] } },
      }),
    ).toEqual([
      '$overlay.thresholdOverrides.blk_cart_free_shipping_bar.tierDiscountCents: expected 0 amounts for the fixed_discount tiers of block "blk_cart_free_shipping_bar", got 1',
    ]);
  });

  /** The pilot cross-sell with a fixed-price merge bundle and a fixed-unit-price expand bundle in USD. */
  function pricedBundleBase(): Record<string, unknown> {
    const base = structuredClone(BASE) as { blocks: Array<Record<string, unknown>> };
    const crossSell = base.blocks.find((b) => b["key"] === "blk_cart_cross_sell")!;
    crossSell["currencyCode"] = "USD";
    crossSell["cartTransformBundles"] = [
      {
        type: "lines_merge",
        parentVariantId: "gid://shopify/ProductVariant/1000000020",
        title: "Story Pair",
        components: [{ variantId: "gid://shopify/ProductVariant/1000000021", quantity: 2 }],
        fixedBundlePriceCents: 3900,
      },
      {
        type: "line_expand",
        parentVariantId: "gid://shopify/ProductVariant/1000000030",
        components: [
          {
            merchandiseId: "gid://shopify/ProductVariant/1000000031",
            quantity: 1,
            fixedUnitPriceCents: 1500,
          },
          {
            merchandiseId: "gid://shopify/ProductVariant/1000000032",
            quantity: 1,
            fixedUnitPriceCents: 900,
          },
        ],
      },
    ];
    return base;
  }

  it("refuses carrying Cart Transform fixed prices across any currency change unless overridden", () => {
    for (const currencyCode of ["CAD", "JPY"]) {
      expect(
        errorsOf(
          { overlayKey: "x", currencyCode, monetaryOverrides: PILOT_MONEY },
          pricedBundleBase(),
        ),
      ).toContain(
        `$overlay.currencyCode: USD -> ${currencyCode} would carry Cart Transform fixed prices across currencies; set cartTransformPriceOverrides for block "blk_cart_cross_sell"`,
      );
    }
    const { profile } = compile(
      {
        overlayKey: "jp",
        currencyCode: "JPY",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: {
          blk_cart_free_shipping_bar: { tierThresholdsCents: [6000, 10000, 15000] },
        },
        cartTransformPriceOverrides: {
          blk_cart_cross_sell: [
            { fixedBundlePriceCents: 5800 },
            { fixedUnitPriceCents: [2200, 1300] },
          ],
        },
      },
      pricedBundleBase(),
    );
    const crossSell = profile.blocks.find((b) => b.key === "blk_cart_cross_sell");
    expect(crossSell).toMatchObject({
      currencyCode: "JPY",
      cartTransformBundles: [
        { fixedBundlePriceCents: 5800 },
        { components: [{ fixedUnitPriceCents: 2200 }, { fixedUnitPriceCents: 1300 }] },
      ],
    });
  });

  it("refuses partial or mismatched cartTransformPriceOverrides", () => {
    const errors = (cartTransformPriceOverrides: unknown) =>
      errorsOf(
        {
          overlayKey: "x",
          currencyCode: "CAD",
          monetaryOverrides: PILOT_MONEY,
          cartTransformPriceOverrides,
        },
        pricedBundleBase(),
      );
    expect(errors({ blk_cart_cross_sell: [{ fixedBundlePriceCents: 5800 }] })[0]).toBe(
      '$overlay.cartTransformPriceOverrides.blk_cart_cross_sell: expected 2 entries for block "blk_cart_cross_sell", got 1',
    );
    expect(
      errors({ blk_cart_cross_sell: [{}, { fixedUnitPriceCents: [2200] }] }).slice(0, 2),
    ).toEqual([
      "$overlay.cartTransformPriceOverrides.blk_cart_cross_sell.0: set fixedBundlePriceCents to replace the bundle's fixed price",
      "$overlay.cartTransformPriceOverrides.blk_cart_cross_sell.1.fixedUnitPriceCents: expected 2 prices for the bundle's fixed-price components, got 1",
    ]);
    expect(errors({ blk_cart_free_shipping_bar: [{}] })[0]).toBe(
      '$overlay.cartTransformPriceOverrides.blk_cart_free_shipping_bar: block "blk_cart_free_shipping_bar" has no cartTransformBundles',
    );
  });

  it("refuses moving a promo bar threshold that names no source currency unless overridden", () => {
    const base = richBase() as { promoPlacements: Array<Record<string, unknown>> };
    delete base.promoPlacements[0]!["currencyCode"];
    expect(
      errorsOf(
        {
          overlayKey: "ca",
          currencyCode: "CAD",
          monetaryOverrides: PILOT_MONEY,
          thresholdOverrides: CAD_BAR,
        },
        base,
      ),
    ).toEqual([
      '$overlay.currencyCode: promo "promo_free_shipping" has freeShippingThresholdCents but no currencyCode, so it cannot move to CAD; set thresholdOverrides for promo "promo_free_shipping"',
    ]);
    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: {
          ...CAD_BAR,
          promo_free_shipping: { freeShippingThresholdCents: 6500 },
        },
      },
      base,
    );
    expect(profile.promoPlacements?.[0]).toMatchObject({
      currencyCode: "CAD",
      freeShippingThresholdCents: 6500,
    });
  });

  /** The pilot with USD fixed quantity breaks on a checkout offer and on a nested post-purchase step. */
  function quantityBreakBase(): Record<string, unknown> {
    const base = structuredClone(BASE) as { blocks: Array<Record<string, unknown>> };
    const upgrade = base.blocks.find((b) => b["key"] === "blk_checkout_hardcover_upgrade")!;
    upgrade["quantityBreakTiers"] = [
      { minQuantity: 2, percentOff: 5 },
      { minQuantity: 3, fixedCentsOff: 500 },
      { minQuantity: 5, fixedUnitPriceCents: 1000 },
    ];
    base.blocks.push({
      key: "blk_pp_funnel",
      surface: "post_purchase",
      slot: "post_purchase_primary",
      displayOrder: 1,
      enabled: true,
      blockType: "post_purchase_funnel",
      steps: [
        {
          stepKey: "pp_bundle",
          heading: "Add another book",
          variantId: "gid://shopify/ProductVariant/1000000003",
          quantityBreakTiers: [{ minQuantity: 2, fixedUnitPriceCents: 1000 }],
        },
      ],
    });
    return base;
  }

  it("refuses carrying USD quantity-break fixed amounts (offer and post-purchase step) into CAD unless overridden", () => {
    const errors = errorsOf(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: CAD_BAR,
      },
      quantityBreakBase(),
    );
    expect(errors).toEqual([
      '$overlay.currencyCode: USD -> CAD would carry blocks:blk_checkout_hardcover_upgrade/quantityBreakTiers/1/fixedCentsOff across currencies; set quantityBreakOverrides for block "blk_checkout_hardcover_upgrade" with quantityBreakTiers',
      '$overlay.currencyCode: USD -> CAD would carry blocks:blk_pp_funnel/steps/pp_bundle/quantityBreakTiers/0/fixedUnitPriceCents across currencies; set quantityBreakOverrides for block "blk_pp_funnel" with steps.pp_bundle',
    ]);
    // Overriding only the offer still refuses the nested step.
    expect(
      errorsOf(
        {
          overlayKey: "ca",
          currencyCode: "CAD",
          monetaryOverrides: PILOT_MONEY,
          thresholdOverrides: CAD_BAR,
          quantityBreakOverrides: {
            blk_checkout_hardcover_upgrade: {
              quantityBreakTiers: [{}, { fixedCentsOff: 700 }, { fixedUnitPriceCents: 1400 }],
            },
          },
        },
        quantityBreakBase(),
      ),
    ).toEqual([errors[1]]);

    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        monetaryOverrides: PILOT_MONEY,
        thresholdOverrides: CAD_BAR,
        quantityBreakOverrides: {
          blk_checkout_hardcover_upgrade: {
            quantityBreakTiers: [{}, { fixedCentsOff: 700 }, { fixedUnitPriceCents: 1400 }],
          },
          blk_pp_funnel: { steps: { pp_bundle: [{ fixedUnitPriceCents: 1350 }] } },
        },
      },
      quantityBreakBase(),
    );
    expect(profile.blocks.find((b) => b.key === "blk_checkout_hardcover_upgrade")).toMatchObject({
      quantityBreakTiers: [
        { minQuantity: 2, percentOff: 5 },
        { minQuantity: 3, fixedCentsOff: 700 },
        { minQuantity: 5, fixedUnitPriceCents: 1400 },
      ],
    });
    const funnel = profile.blocks.find((b) => b.key === "blk_pp_funnel");
    expect(funnel?.blockType === "post_purchase_funnel" && funnel.steps[0]).toMatchObject({
      quantityBreakTiers: [{ minQuantity: 2, fixedUnitPriceCents: 1350 }],
    });
    // Same currency: nothing to replace.
    expect(compile({ overlayKey: "us", currencyCode: "USD" }, quantityBreakBase()).ok).toBe(true);
  });

  it("refuses quantity-break overrides whose tier count or kinds do not match", () => {
    const errors = (quantityBreakOverrides: unknown) =>
      errorsOf(
        {
          overlayKey: "ca",
          currencyCode: "CAD",
          monetaryOverrides: PILOT_MONEY,
          quantityBreakOverrides,
        },
        quantityBreakBase(),
      );
    expect(
      errors({
        blk_checkout_hardcover_upgrade: { quantityBreakTiers: [{ fixedCentsOff: 700 }] },
      })[0],
    ).toBe(
      "$overlay.quantityBreakOverrides.blk_checkout_hardcover_upgrade.quantityBreakTiers: expected 3 entries, one per quantity break tier, got 1",
    );
    expect(
      errors({
        blk_checkout_hardcover_upgrade: {
          quantityBreakTiers: [{}, { fixedUnitPriceCents: 700 }, { fixedUnitPriceCents: 1400 }],
        },
      })[0],
    ).toBe(
      '$overlay.quantityBreakOverrides.blk_checkout_hardcover_upgrade.quantityBreakTiers.1: tier 1 is fixedCentsOff; set { "fixedCentsOff": <minor units> }',
    );
    expect(errors({ blk_pp_funnel: { steps: { pp_missing: [{}] } } })[0]).toBe(
      '$overlay.quantityBreakOverrides.blk_pp_funnel.steps.pp_missing: unknown stepKey in block "blk_pp_funnel"',
    );
  });

  it("refuses uncovered monetary fields (subtotal ranges, price filters, upgrade deltas) on a currency change", () => {
    const base = structuredClone(BASE) as {
      rulesets: Array<{
        id: string;
        rules: Array<{ id: string; action: Record<string, unknown> }>;
      }>;
    };
    const monetize = base.rulesets.find((r) => r.id === "rs_thank_you_monetize")!;
    const backfill = monetize.rules.find((r) => r.id === "r_bestsellers_backfill")!;
    // A zero amount means the same in every currency, so only maxPriceCents needs replacing.
    backfill.action["minPriceCents"] = 0;
    backfill.action["maxPriceCents"] = 4500;
    const PRICE_FILTER =
      "rulesets:rs_thank_you_monetize/rules/r_bestsellers_backfill/action/maxPriceCents";

    const errors = errorsOf(
      { overlayKey: "ca", currencyCode: "CAD", thresholdOverrides: CAD_BAR },
      base,
    );
    expect(errors).toEqual([
      `$overlay.currencyCode: USD -> CAD would carry priceDeltaCents at ${UPGRADE_DELTA} across currencies; set monetaryOverrides["${UPGRADE_DELTA}"]`,
      `$overlay.currencyCode: USD -> CAD would carry minCents at ${COPURCHASE_MIN} across currencies; set monetaryOverrides["${COPURCHASE_MIN}"]`,
      `$overlay.currencyCode: USD -> CAD would carry maxPriceCents at ${PRICE_FILTER} across currencies; set monetaryOverrides["${PRICE_FILTER}"]`,
    ]);
    // A partial override still refuses whatever it left out.
    expect(
      errorsOf(
        {
          overlayKey: "ca",
          currencyCode: "CAD",
          thresholdOverrides: CAD_BAR,
          monetaryOverrides: { [UPGRADE_DELTA]: 1300 },
        },
        base,
      ),
    ).toEqual(errors.slice(1));

    const { profile } = compile(
      {
        overlayKey: "ca",
        currencyCode: "CAD",
        thresholdOverrides: CAD_BAR,
        monetaryOverrides: { ...PILOT_MONEY, [PRICE_FILTER]: 2000 },
      },
      base,
    );
    const ruleset = profile.rulesets.find((r) => r.id === "rs_thank_you_monetize")!;
    expect(ruleset.rules.find((r) => r.id === "r_bestsellers_backfill")?.action).toMatchObject({
      minPriceCents: 0,
      maxPriceCents: 2000,
    });
    expect(ruleset.rules.find((r) => r.id === "r_personalized_copurchase")?.conditions[1]).toEqual({
      type: "cart_subtotal",
      minCents: 3500,
    });
    const upgrade = profile.rulesets.find((r) => r.id === "rs_checkout_hardcover_upgrade")!;
    expect(upgrade.rules[0]!.action).toMatchObject({ upgrades: [{ priceDeltaCents: 1300 }] });
  });

  it("refuses monetaryOverrides that name no monetary field", () => {
    expect(
      errorsOf({
        overlayKey: "ca",
        monetaryOverrides: { "rulesets:rs_cart_gift_wrap/rules/nope/minCents": 1 },
      }),
    ).toEqual([
      "$overlay.monetaryOverrides.rulesets:rs_cart_gift_wrap/rules/nope/minCents: no such monetary field (quantity breaks, Cart Transform prices and progress/promo bar thresholds use their dedicated overrides)",
    ]);
    expect(
      parseConvertOverlay({
        overlayKey: "x",
        monetaryOverrides: { "rulesets:a/__proto__/minCents": 1 },
      }).ok,
    ).toBe(false);
  });

  it("refuses unknown currency codes", () => {
    const result = resolveProfileOverlay(BASE, { overlayKey: "xx", currencyCode: "ZZZ" });
    expect(!result.ok && result.errors).toEqual([
      "$overlay.currencyCode: Unknown ISO-4217 currency code",
    ]);
  });

  it("merges countries into targeted resources and leaves global resources global", () => {
    const base = richBase();
    (base["surveys"] as Array<Record<string, unknown>>)[0]!["targetCountries"] = undefined;
    const { profile } = compile(
      { overlayKey: "uk", targetingOverrides: { countries: ["GB"] } },
      base,
    );
    expect(profile.landingPages[0]!.targeting.countries).toEqual(["CA", "GB", "US"]);
    expect(profile.promoPlacements?.[0]?.targeting?.countries).toEqual(["GB", "US"]);
    expect(profile.surveys[0]!.targetCountries).toBeUndefined();
  });

  it("replaceCountries pins every country-targetable resource", () => {
    const { profile } = compile(
      { overlayKey: "uk", targetingOverrides: { countries: ["GB"], replaceCountries: true } },
      richBase(),
    );
    expect(profile.landingPages[0]!.targeting.countries).toEqual(["GB"]);
    expect(profile.promoPlacements?.[0]?.targeting?.countries).toEqual(["GB"]);
    expect(profile.surveys[0]!.targetCountries).toEqual(["GB"]);
  });

  it("toggles experiments by status and refuses concluded ones", () => {
    const { profile } = compile({
      overlayKey: "eu",
      enableFlags: { exp_thank_you_monetize_v1: false },
    });
    expect(profile.experiments[0]!.status).toBe("paused");
    const concluded = structuredClone(BASE) as { experiments: Array<Record<string, unknown>> };
    concluded.experiments[0]!["status"] = "concluded";
    concluded.experiments[0]!["winnerVariantKey"] = "control";
    const result = resolveProfileOverlay(concluded, {
      overlayKey: "eu",
      enableFlags: { exp_thank_you_monetize_v1: true },
    });
    expect(!result.ok && result.errors[0]).toMatch(/is concluded and cannot be toggled/);
  });
});

describe("fail-closed refusals", () => {
  it.each([
    ["enableFlags", { enableFlags: { blk_does_not_exist: false } }],
    ["copyOverrides", { copyOverrides: { lp_missing: { heading: "Hi" } } }],
    [
      "thresholdOverrides",
      { thresholdOverrides: { blk_missing: { freeShippingThresholdCents: 1 } } },
    ],
  ])("refuses unknown target keys in %s", (field, patch) => {
    const errors = errorsOf({ overlayKey: "x", ...patch });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(new RegExp(`^\\$overlay\\.${field}\\..*: unknown target key`));
  });

  it("refuses unknown overlay fields and unknown host fields", () => {
    expect(errorsOf({ overlayKey: "x", blocks: [] })[0]).toMatch(/Unrecognized key/);
    expect(errorsOf({ overlayKey: "x", host: { region: "eu" } })[0]).toMatch(
      /^\$overlay\.host: Unrecognized key/,
    );
  });

  it("refuses copy fields the target does not have and targets of the wrong type", () => {
    expect(
      errorsOf({ overlayKey: "x", copyOverrides: { blk_cart_cross_sell: { body: "Hi" } } }),
    ).toEqual([
      '$overlay.copyOverrides.blk_cart_cross_sell.body: blocks "blk_cart_cross_sell" has no body copy',
    ]);
    expect(
      errorsOf({
        overlayKey: "x",
        thresholdOverrides: { blk_cart_cross_sell: { freeShippingThresholdCents: 5 } },
      })[0],
    ).toMatch(/is a smart_cart_cross_sell, not a smart_cart_progress_bar/);
    expect(
      errorsOf({
        overlayKey: "x",
        thresholdOverrides: { blk_cart_free_shipping_bar: { tierThresholdsCents: [100, 200] } },
      })[0],
    ).toMatch(/expected 3 thresholds/);
  });

  it("refuses ambiguous keys unless domain-qualified", () => {
    const base = structuredClone(BASE) as {
      surveys: Array<Record<string, unknown>>;
      blocks: Array<Record<string, unknown>>;
    };
    base.surveys[0]!["key"] = "blk_cart_cross_sell";
    base.blocks.find((b) => b["key"] === "blk_thank_you_attribution_survey")!["surveyKey"] =
      "blk_cart_cross_sell";
    expect(
      errorsOf({ overlayKey: "x", enableFlags: { blk_cart_cross_sell: false } }, base)[0],
    ).toMatch(/ambiguous target key "blk_cart_cross_sell" matches blocks, surveys/);
    const { profile } = compile(
      { overlayKey: "x", enableFlags: { "surveys:blk_cart_cross_sell": false } },
      base,
    );
    expect(profile.surveys[0]!.enabled).toBe(false);
    expect(profile.blocks.find((b) => b.key === "blk_cart_cross_sell")?.enabled).toBe(true);
  });

  it("refuses prototype-polluting keys", () => {
    const overlay = JSON.parse('{"overlayKey":"x","enableFlags":{"__proto__":true}}') as unknown;
    expect(errorsOf(overlay)[0]).toMatch(/forbidden key "__proto__"/);
  });

  it.each([
    [
      "Shopify Admin token in copy",
      { copyOverrides: { blk_cart_cross_sell: { heading: "shpat_0123456789abcdef0123456789" } } },
    ],
    [
      "email PII in copy",
      { copyOverrides: { blk_cart_cross_sell: { heading: "Write to jane.doe@example.com" } } },
    ],
    ["phone PII in description", { description: "Call +1 (415) 555-0134 for help" }],
    ["plaintext secret in host", { host: { secretSlotRef: "shpat_0123456789abcdef0123456789" } }],
    ["secret-bearing key", { host: { apiToken: "doppler:x/y:Z" } }],
  ])("refuses %s", (_label, patch) => {
    const errors = errorsOf({ overlayKey: "x", ...patch });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(
      /plaintext secret|PII detected|secret-bearing key|secret reference URI/,
    );
  });

  it("refuses an overlay whose result fails the profile schema", () => {
    const errors = errorsOf({
      overlayKey: "x",
      host: { adapter: "commerce", deployment: "shopify", shopDomain: "localhost" },
    });
    expect(errors.join("\n")).toMatch(/shopDomain must be a lowercase public hostname/);
    const commerceOnShopify = errorsOf({
      overlayKey: "x",
      host: { shopDomain: "shop.pilot.example" },
    });
    expect(commerceOnShopify.join("\n")).toMatch(
      /^\(after overlay\) host\.shopDomain: shopify adapter requires/m,
    );
  });

  it("refuses an invalid base profile before touching the overlay", () => {
    expect(errorsOf(US, { ...BASE, host: { adapter: "shopify" } })[0]).toMatch(/^base: /);
  });
});
