// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The config root entry loads database code that cannot run under happy-dom.
import type { ProfileDiffPlan } from "@archwayai/convert-config";
import { parseConvertProfile } from "@archwayai/convert-config/schema";
import type { Ruleset } from "@archwayai/convert-rules-engine/types";
import Editor from "../src/app/config/editor";
import {
  buildExperiment,
  buildOffer,
  buildPromo,
  buildSurvey,
  experimentDefaults,
  GuidedBuilders,
  MALFORMED_MESSAGE,
  offerDefaults,
  promoDefaults,
  readDraft,
  surveyDefaults,
  type Built,
} from "../src/app/config/guided-builders";
import { collectCatalogItems } from "../src/app/rulesets/preview";
import Sandbox from "../src/app/rulesets/sandbox";
import { computeSampleSize, SampleSizeCalculator } from "../src/app/sample-size-calculator";
import { sample } from "../src/sample";

const profileText = JSON.stringify(sample, null, 2);
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const mount = (node: ReactNode) => act(() => root.render(node));
const shown = () => container.textContent ?? "";
function control<T extends HTMLElement>(label: string): T {
  const match = [...container.querySelectorAll("label")].find((node) =>
    node.textContent?.startsWith(label),
  );
  const field = match?.htmlFor
    ? container.querySelector(`[id="${match.htmlFor}"]`)
    : match?.querySelector("input, select");
  if (!field) throw new Error("No control labelled " + label);
  return field as T;
}
function enter(label: string, value: string) {
  const field = control<HTMLInputElement | HTMLSelectElement>(label);
  const proto = field instanceof HTMLSelectElement ? HTMLSelectElement : HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(
      new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }),
    );
  });
}
const button = (name: string) => {
  const match = [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  if (!match) throw new Error("No button " + name);
  return match;
};

function accepted(built: Built) {
  if (!built.ok) throw new Error(built.message);
  const parsed = parseConvertProfile(JSON.parse(JSON.stringify(built.profile)));
  expect(parsed.ok ? [] : parsed.errors).toEqual([]);
  return built.profile;
}

const outputs = () => [...container.querySelectorAll("p[aria-live]")].map((p) => p.textContent);

describe("sample size calculator", () => {
  // Generated with crates/convert-kernel compute_sample_size at the same inputs.
  it.each([
    [0.04, 0.15, 0.05, 0.8, 2000, 17943, 18],
    [0.1, 0.2, 0.05, 0.8, 1000, 3841, 8],
    [0.025, 0.5, 0.01, 0.9, 2000, 5764, 6],
    [0.1, 0.1, 0.05, 0.9, 2000, 19747, 20],
    [0.237, 0.33, 0.01, 0.8, 2000, 762, 1],
    // Tiny effects: a 1e-7 erfc approximation drifts by several exposures here.
    [0.001, 0.01, 0.05, 0.8, 2000, 157603931, 157604],
    [0.001, 0.01, 0.01, 0.9, 2000, 298775109, 298776],
  ])(
    "matches the kernel for p=%s lift=%s alpha=%s power=%s",
    (p, lift, alpha, power, traffic, arm, days) => {
      expect(
        computeSampleSize({
          baselineRate: p,
          mdeRelative: lift,
          alpha,
          power,
          dailyTraffic: traffic,
        }),
      ).toEqual({
        ok: true,
        controlExposures: arm,
        treatmentExposures: arm,
        totalExposures: arm * 2,
        estimatedDays: days,
      });
    },
  );

  it("rejects the inputs the kernel rejects with guidance", () => {
    const base = {
      baselineRate: 0.04,
      mdeRelative: 0.15,
      alpha: 0.05,
      power: 0.8,
      dailyTraffic: 2000,
    };
    for (const change of [
      { baselineRate: 0 },
      { baselineRate: 1 },
      { baselineRate: 0.9, mdeRelative: 0.2 },
      { mdeRelative: 0 },
      { dailyTraffic: 0 },
      { dailyTraffic: 1.5 },
      { baselineRate: Number.NaN },
      { baselineRate: 1e-9, mdeRelative: 1e-9 },
    ]) {
      const result = computeSampleSize({ ...base, ...change });
      expect(result.ok, JSON.stringify(change)).toBe(false);
      if (!result.ok) expect(result.message).not.toMatch(/NaN|Infinity/);
    }
  });

  it("recomputes as inputs change and never shows NaN", () => {
    mount(<SampleSizeCalculator />);
    expect(shown()).toContain("17,943");
    expect(shown()).toContain("35,886");
    expect(shown()).toContain("18 days");
    enter("Baseline conversion rate", "10");
    enter("Minimum detectable lift", "20");
    enter("Daily eligible traffic", "1000");
    expect(shown()).toContain("3,841");
    expect(shown()).toContain("7,682");
    expect(shown()).toContain("8 days");
    enter("Statistical power", "0.9");
    enter("Significance level", "0.01");
    expect(shown()).not.toContain("3,841");
    enter("Baseline conversion rate", "");
    expect(shown()).toContain("Enter a number in every field.");
    enter("Baseline conversion rate", "95");
    expect(shown()).toContain("below a 100% conversion rate");
    expect(shown()).not.toMatch(/NaN|Infinity/);
  });

  it("labels every control and adds no KPI tiles", () => {
    const html = renderToStaticMarkup(<SampleSizeCalculator />);
    expect(html).not.toContain("kpi");
    mount(<SampleSizeCalculator />);
    for (const field of container.querySelectorAll("input, select"))
      expect(field.closest("label")?.textContent?.trim()).toBeTruthy();
    expect(container.querySelector("[aria-live=polite]")).not.toBeNull();
  });
});

describe("guided builders", () => {
  const profile = readDraft(profileText)!;

  it("builds promo bars with countdowns and consent-gated overlays", () => {
    const bar = accepted(
      buildPromo(profile, {
        ...promoDefaults,
        secondMessage: "Ends soon",
        countdown: "fixed",
        endsAt: "2027-02-01T09:30",
      }),
    );
    expect(bar["promoPlacements"]).toContainEqual(
      expect.objectContaining({
        kind: "promo_bar",
        key: "new-promo",
        messages: ["Free shipping on orders over $50", "Ends soon"],
        completedMessage: "You unlocked free shipping",
        freeShippingThresholdCents: 5000,
        countdown: { mode: "fixed", endsAtIso: new Date("2027-02-01T09:30").toISOString() },
      }),
    );
    accepted(buildPromo(profile, { ...promoDefaults, countdown: "evergreen", durationHours: "2" }));
    const overlay = accepted(
      buildPromo(profile, {
        ...promoDefaults,
        kind: "promo_overlay",
        key: "restock_overlay",
        trigger: "scroll_percent",
        triggerValue: "40",
        leadCapture: true,
        sms: true,
        slotRef: "doppler:convert/campaigns-webhook",
      }),
    );
    expect(overlay["promoPlacements"]).toContainEqual(
      expect.objectContaining({
        kind: "promo_overlay",
        triggers: [{ type: "scroll_percent", minPercent: 40 }],
        leadCapture: expect.objectContaining({
          channels: ["email", "sms"],
          consentRequired: true,
          campaignsWebhookSlotRef: "doppler:convert/campaigns-webhook",
        }),
      }),
    );
    for (const slotRef of ["https://hooks.example.com/abc", "raw-webhook-signing-value"]) {
      const built = buildPromo(profile, {
        ...promoDefaults,
        kind: "promo_overlay",
        key: "restock_overlay",
        leadCapture: true,
        slotRef,
      });
      expect(built).toMatchObject({ ok: false, message: expect.stringContaining("never a URL") });
    }
  });

  it("replaces a placement with the same key instead of duplicating it", () => {
    const next = accepted(
      buildPromo(profile, { ...promoDefaults, key: "studio-weekend-shipping" }),
    );
    expect(next["promoPlacements"]).toHaveLength(2);
  });

  it("builds choice and scale surveys with incentives", () => {
    const choice = accepted(buildSurvey(profile, { ...surveyDefaults, couponCode: "THANKS10" }));
    expect(choice["surveys"]).toContainEqual({
      key: "new-survey",
      prompt: "What brought you to the store today?",
      questionType: "single_choice",
      options: [
        { key: "search", label: "Search" },
        { key: "social-media", label: "Social media" },
        { key: "friend-or-family", label: "Friend or family" },
      ],
      incentive: { couponCode: "THANKS10" },
    });
    accepted(buildSurvey(profile, { ...surveyDefaults, questionType: "nps", options: "" }));
    expect(buildSurvey(profile, { ...surveyDefaults, options: "Only one" })).toMatchObject({
      ok: false,
    });
  });

  it("attaches quantity breaks and bundles to an existing offer block", () => {
    const breaks = accepted(buildOffer(profile, { ...offerDefaults, blockKey: "pair" }));
    expect(breaks["blocks"]).toContainEqual(
      expect.objectContaining({
        key: "pair",
        quantityBreakTiers: [
          { minQuantity: 2, percentOff: 10 },
          { minQuantity: 4, percentOff: 15 },
        ],
      }),
    );
    const bundle = accepted(
      buildOffer(profile, {
        ...offerDefaults,
        blockKey: "cart-offer",
        mode: "bundle",
        parentVariantId: "tea-set",
        title: "Tea set",
        components: "teapot, stoneware-mug",
      }),
    );
    expect(bundle["blocks"]).toContainEqual(
      expect.objectContaining({
        key: "cart-offer",
        cartTransformBundles: [
          {
            type: "lines_merge",
            parentVariantId: "tea-set",
            title: "Tea set",
            components: [
              { variantId: "teapot", quantity: 1 },
              { variantId: "stoneware-mug", quantity: 1 },
            ],
            discountPercent: 10,
          },
        ],
      }),
    );
    expect(buildOffer(profile, { ...offerDefaults, blockKey: "care" })).toMatchObject({
      ok: false,
    });
    expect(
      buildOffer(profile, { ...offerDefaults, blockKey: "pair", tiers: "4:10, 2:5" }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("builds experiments whose holdout and treatment weights sum to 100 and binds running checkout blocks", () => {
    // Unbound running checkout experiment fails closed so it cannot go live with zero exposures.
    expect(
      buildExperiment(profile, { ...experimentDefaults, status: "running", treatmentWeight: "30" }),
    ).toMatchObject({ ok: false });

    const next = accepted(
      buildExperiment(profile, {
        ...experimentDefaults,
        status: "running",
        treatmentWeight: "30",
        blockKey: "pair",
      }),
    );
    expect(next["experiments"]).toContainEqual(
      expect.objectContaining({
        key: "new-experiment",
        status: "running",
        variants: [
          { variantKey: "control_holdout", weight: 70, isHoldout: true },
          { variantKey: "treatment", weight: 30, blockKey: "pair" },
        ],
      }),
    );
    expect(next["blocks"]).toContainEqual(
      expect.objectContaining({
        key: "pair",
        experimentKey: "new-experiment",
      }),
    );
    expect(
      buildExperiment(profile, { ...experimentDefaults, treatmentWeight: "100" }),
    ).toMatchObject({
      ok: false,
    });
  });

  it("sends the updated profile to the editor pipeline", () => {
    const update = vi.fn<(text: string) => void>();
    mount(<GuidedBuilders profileText={profileText} locked={false} onUpdateProfile={update} />);
    act(() => button("Add placement").click());
    act(() => button("Experiment").click());
    enter("Treatment weight", "25");
    expect(shown()).toContain("Control holdout weight 75%");
    act(() => button("Add experiment").click());
    expect(update).toHaveBeenCalledTimes(2);
    const added = JSON.parse(update.mock.calls[1]![0]);
    expect(parseConvertProfile(added).ok).toBe(true);
    expect(added.experiments.at(-1).variants.map((v: { weight: number }) => v.weight)).toEqual([
      75, 25,
    ]);
    expect(shown()).toContain("Experiment new-experiment saved");
  });

  it("disables saving while the editor JSON is malformed or locked", () => {
    mount(<GuidedBuilders profileText="{" locked={false} onUpdateProfile={vi.fn()} />);
    expect(shown()).toContain(MALFORMED_MESSAGE);
    expect(button("Add placement").disabled).toBe(true);
    mount(<GuidedBuilders profileText={profileText} locked onUpdateProfile={vi.fn()} />);
    expect(shown()).not.toContain(MALFORMED_MESSAGE);
    expect(button("Add placement").disabled).toBe(true);
  });

  it("keeps a single editor textarea and the existing button hierarchy", () => {
    const digest = "a".repeat(64);
    const plan: ProfileDiffPlan = {
      valid: true,
      validationErrors: [],
      hasChanges: false,
      currentDigest: digest,
      desiredDigest: digest,
      summary: { added: 0, updated: 0, removed: 0, unchanged: 6 },
      changes: [],
    };
    const markup = renderToStaticMarkup(
      <Editor
        initialProfile={profileText}
        baselinePlan={plan}
        currentVersion={1}
        currentDigest={digest}
        applyEnabled={false}
      />,
    );
    expect(markup.match(/<textarea/g)).toHaveLength(1);
    expect(markup.match(/data-variant="primary"/g)).toHaveLength(2);
    expect(markup.match(/>Validate</g)).toHaveLength(1);
    expect(markup).toContain(`<code class="digest">${digest}</code>`);
    expect(markup).toContain("Guided builders");
  });
});

describe("cart sandbox catalog", () => {
  const giftRule: Ruleset = {
    id: "tea",
    name: "Tea service",
    version: 1,
    enabled: true,
    rules: [
      {
        id: "teapot-towel",
        match: "all",
        conditions: [{ type: "cart_contains_variant", operator: "any", variantIds: ["teapot"] }],
        action: { type: "static_variants", variantIds: ["tea-towel"] },
      },
    ],
  };
  const catalog = collectCatalogItems([sample.rulesets, sample.blocks, sample.landingPages]);

  it("collects workspace variants including upgrades, line-expand components, and exclusions without the default mug", () => {
    expect(catalog.map((item) => item.variantId)).toEqual(
      expect.arrayContaining(["linen-towel", "coaster-set", "gift-wrap", "teapot"]),
    );
    expect(catalog.map((item) => item.variantId)).not.toContain("stoneware-mug");
    const extra = collectCatalogItems([
      {
        upgrades: [{ fromVariantId: "std-cup", toVariantId: "pro-cup" }],
        components: [{ merchandiseId: "saucer-1" }],
        excludedVariantIds: ["gift-card-1"],
      },
    ]);
    expect(extra.map((item) => item.variantId)).toEqual(
      expect.arrayContaining(["std-cup", "pro-cup", "saucer-1", "gift-card-1"]),
    );
  });

  it("keeps the default mug behaviour", () => {
    const html = renderToStaticMarkup(<Sandbox rulesets={sample.rulesets} />);
    expect(html).toContain("Stoneware mug ($25.00)");
    mount(<Sandbox rulesets={sample.rulesets} catalogItems={catalog} />);
    expect(control<HTMLSelectElement>("Cart item").value).toBe("stoneware-mug");
    expect(control<HTMLInputElement>("Quantity").value).toBe("2");
    enter("Quantity", "1");
    expect(outputs()[0]).toMatch(/coaster-set/);
    enter("Country", "CA");
    expect(outputs()[0]).toMatch(/No match/);
  });

  it("evaluates rulesets against a selected workspace item and price", () => {
    mount(<Sandbox rulesets={[...sample.rulesets, giftRule]} catalogItems={catalog} />);
    expect(outputs()[2]).toMatch(/No match/);
    enter("Cart item", "teapot");
    expect(outputs()[2]).toMatch(/tea-towel/);
    enter("Unit price", "10");
    expect(shown()).toContain("Subtotal $20.00");
    expect(outputs()[0]).toMatch(/No match/);
    enter("Unit price", "30");
    expect(outputs()[0]).toMatch(/linen-towel/);
    enter("Cart item", "custom");
    expect(shown()).toContain("Enter a variant ID without spaces.");
    enter("Custom variant ID", "teapot");
    expect(outputs()[2]).toMatch(/tea-towel/);

    // Clearing the editable unit price then switching back to the fixed-price mug restores validity.
    enter("Unit price", "");
    expect(shown()).toContain("Enter a unit price");
    enter("Cart item", "stoneware-mug");
    expect(shown()).toContain("Subtotal $50.00");
    expect(outputs()[0]).toMatch(/linen-towel/);
  });

  it("supports simulating a distinct product ID alongside a variant ID", () => {
    const combinedRule: Ruleset = {
      id: "product-and-variant",
      name: "Tea service check",
      version: 1,
      enabled: true,
      rules: [
        {
          id: "both",
          match: "all",
          conditions: [
            { type: "cart_contains_product", operator: "any", productIds: ["tea-service"] },
            { type: "cart_contains_variant", operator: "any", variantIds: ["teapot"] },
          ],
          action: { type: "static_variants", variantIds: ["tea-strainer"] },
        },
      ],
    };
    mount(<Sandbox rulesets={[combinedRule]} catalogItems={catalog} />);
    enter("Cart item", "teapot");
    expect(outputs()[0]).toMatch(/No match/);
    enter("Product ID", "tea-service");
    expect(outputs()[0]).toMatch(/tea-strainer/);
  });
});
