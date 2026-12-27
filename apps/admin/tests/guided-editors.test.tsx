// @vitest-environment happy-dom
import "./form-controls";
import { act, useState, type ReactNode } from "react";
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
  bundleVariants,
  buildPromo,
  buildSurvey,
  experimentDefaults,
  experimentFormFromEntry,
  GuidedBuilders,
  MALFORMED_MESSAGE,
  offerDefaults,
  promoDefaults,
  promoFormFromEntry,
  readDraft,
  surveyDefaults,
  surveyFormFromEntry,
  type Built,
} from "../src/app/config/guided-builders";
import { collectCatalogItems } from "../src/app/rulesets/preview";
import Sandbox from "../src/app/rulesets/sandbox";
import {
  computeSampleSize,
  SampleSizeCalculator,
  workedExample,
} from "../src/app/sample-size-calculator";
import { shortenIds } from "../src/ids";
import { sample } from "../src/sample";

const profileText = JSON.stringify(sample, null, 2);
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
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
  const match = [...container.querySelectorAll("button")].find(
    (b) =>
      b.textContent === name ||
      (name === "Publish" && /^Publish \d+ changes?$/.test(b.textContent ?? "")),
  );
  if (!match) throw new Error("No button " + name);
  return match;
};

function selectTab(name: string) {
  act(() => button(name).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })));
}

function accepted(built: Built) {
  if (!built.ok) throw new Error(built.message);
  const parsed = parseConvertProfile(JSON.parse(JSON.stringify(built.profile)));
  expect(parsed.ok ? [] : parsed.errors).toEqual([]);
  return built.profile;
}

const outputs = () => [...container.querySelectorAll("p[aria-live]")].map((p) => p.textContent);
const offeredVariants = (index: number) =>
  [
    ...container
      .querySelectorAll(".check-layout .columns > section")
      [index]!.querySelectorAll("[data-offered-variant]"),
  ].map((node) => node.textContent);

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
    enter("Conversion rate today", "10");
    enter("Smallest lift you want to find (%)", "20");
    expect(shown()).toContain("Tests a move from 10.0% to 12.0% conversion.");
    enter("Visitors a day", "2.5");
    expect(shown()).toContain("Enter a whole number of visitors.");
    enter("Visitors a day", "1000");
    expect(shown()).toContain("3,841");
    expect(shown()).toContain("7,682");
    expect(shown()).toContain("8 days");
    enter("Chance to detect a real lift", "0.9");
    enter("Confidence", "0.01");
    expect(shown()).not.toContain("3,841");
    enter("Conversion rate today", "");
    expect(shown()).toContain("Enter a number in every field.");
    expect(shown()).not.toContain("Tests a move");
    enter("Conversion rate today", "95");
    expect(shown()).toContain("The test conversion rate must stay below 100%.");
    expect(shown()).not.toMatch(/NaN|Infinity/);
  });

  it("explains the relative lift with a worked example", () => {
    mount(<SampleSizeCalculator />);
    expect(shown()).toContain("Tests a move from 4.0% to 4.6% conversion.");
    expect(workedExample(0.033, 0.1)).toBe("Tests a move from 3.3% to 3.63% conversion.");
    expect(workedExample(0.01, 0.001)).toBe("Tests a move from 1.0% to 1.001% conversion.");
  });

  it("names the field to fix when the lift or significance level is out of range", () => {
    const valid = {
      baselineRate: 0.04,
      mdeRelative: 0.15,
      alpha: 0.05,
      power: 0.8,
      dailyTraffic: 2000,
    };
    expect(computeSampleSize({ ...valid, mdeRelative: 0 })).toEqual({
      ok: false,
      message: "Enter a relative lift above 0%.",
      field: "lift",
    });
    expect(computeSampleSize({ ...valid, alpha: 0.9 })).toEqual({
      ok: false,
      message: "Choose a significance level below the statistical power.",
    });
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

const savedBundle = (built: Record<string, unknown>) =>
  (built["blocks"] as Record<string, unknown>[]).find((b) => b["key"] === "cart-offer")![
    "cartTransformBundles"
  ];

describe("guided builders", () => {
  it("offers only known variant IDs and leaves product IDs out of bundle lines", () => {
    expect(
      bundleVariants({
        rulesets: [{ rules: [{ action: { variantIds: ["mug", "bowl", "mug"] } }] }],
        blocks: [{ steps: [{ variantId: "dish", productId: "set" }] }],
        other: { variantId: "private" },
      }),
    ).toEqual(["mug", "bowl", "dish"]);
  });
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
        countdown: { mode: "fixed", endsAtIso: new Date("2027-02-01T09:30Z").toISOString() },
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

  it("parses and formats promo free-shipping thresholds without float drift across currencies", () => {
    const withCurrency = (key: string, currencyCode: string) => ({
      ...profile,
      promoPlacements: [
        ...(profile["promoPlacements"] as Record<string, unknown>[]),
        {
          kind: "promo_bar",
          key,
          enabled: true,
          currencyCode,
          messages: ["Free shipping"],
        },
      ],
    });
    const buildThreshold = (
      baseProfile: Record<string, unknown>,
      key: string,
      freeShippingThreshold: string,
    ) => buildPromo(baseProfile, { ...promoDefaults, key, freeShippingThreshold });

    // USD (2 decimals): exact values including 0 and 19.99; rejects sub-cent float-drift traps and non-decimals.
    for (const [input, expected] of [
      ["0", 0],
      ["0.00", 0],
      ["19.99", 1999],
      ["19.5", 1950],
      ["19.50", 1950],
      ["50", 5000],
      ["90071992547409.91", Number.MAX_SAFE_INTEGER],
    ] as const) {
      const built = accepted(buildThreshold(profile, "usd-bar", input));
      expect(built["promoPlacements"], input).toContainEqual(
        expect.objectContaining({ key: "usd-bar", freeShippingThresholdCents: expected }),
      );
    }
    for (const bad of ["1.005", "35.855", "-1", "1e3", "0x10", "Infinity", "90071992547409.92"]) {
      expect(buildThreshold(profile, "usd-bar", bad), bad).toMatchObject({ ok: false });
    }

    // JPY (0 decimals): accepts whole yen and trailing .0; rejects fractional yen.
    const jpyProfile = withCurrency("jpy-bar", "JPY");
    for (const [input, expected] of [
      ["0", 0],
      ["8000", 8000],
      ["8000.0", 8000],
    ] as const) {
      const built = accepted(buildThreshold(jpyProfile, "jpy-bar", input));
      expect(built["promoPlacements"], `JPY ${input}`).toContainEqual(
        expect.objectContaining({ key: "jpy-bar", freeShippingThresholdCents: expected }),
      );
    }
    for (const bad of ["8000.5", "1.005", "-100", "1e3"]) {
      expect(buildThreshold(jpyProfile, "jpy-bar", bad), `JPY ${bad}`).toMatchObject({
        ok: false,
      });
    }

    // KWD (3 decimals): accepts 1.005 and 35.855 exactly; rejects 4th non-zero decimal.
    const kwdProfile = withCurrency("kwd-bar", "KWD");
    for (const [input, expected] of [
      ["0", 0],
      ["1.005", 1005],
      ["35.855", 35855],
      ["19.99", 19990],
    ] as const) {
      const built = accepted(buildThreshold(kwdProfile, "kwd-bar", input));
      expect(built["promoPlacements"], `KWD ${input}`).toContainEqual(
        expect.objectContaining({ key: "kwd-bar", freeShippingThresholdCents: expected }),
      );
    }
    expect(buildThreshold(kwdProfile, "kwd-bar", "1.0005")).toMatchObject({ ok: false });

    // Formatting strips trailing decimal zeros and avoids float division loss at MAX_SAFE_INTEGER.
    const formatOf = (cents: number, currencyCode?: string) =>
      promoFormFromEntry({
        kind: "promo_bar",
        key: "fmt",
        messages: ["Hi"],
        ...(currencyCode ? { currencyCode } : {}),
        freeShippingThresholdCents: cents,
      }).freeShippingThreshold;
    expect(formatOf(8000, "JPY")).toBe("8000");
    expect(formatOf(5000, "USD")).toBe("50");
    expect(formatOf(5000)).toBe("50");
    expect(formatOf(1950, "USD")).toBe("19.5");
    expect(formatOf(1999, "USD")).toBe("19.99");
    expect(formatOf(0, "USD")).toBe("0");
    expect(formatOf(1005, "KWD")).toBe("1.005");
    expect(formatOf(1050, "KWD")).toBe("1.05");
    expect(formatOf(1000, "KWD")).toBe("1");
    expect(formatOf(Number.MAX_SAFE_INTEGER, "USD")).toBe("90071992547409.91");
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
    expect(
      accepted(
        buildOffer(profile, {
          ...offerDefaults,
          blockKey: "pair",
          tiers: "2 items: 10% off, 4 items: 15% off",
        }),
      ),
    ).toEqual(breaks);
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

    const unbound = {
      ...profile,
      blocks: (profile["blocks"] as Record<string, unknown>[]).map((block) => {
        const { experimentKey: _owner, ...rest } = block;
        return block["key"] === "pair" ? rest : block;
      }),
    };
    const next = accepted(
      buildExperiment(unbound, {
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

  it("never takes a checkout block from the experiment that owns it", () => {
    const second = {
      key: "second",
      name: "Second",
      surface: "checkout",
      slot: "after_items",
      status: "draft",
      variants: [
        { variantKey: "control_holdout", weight: 50, isHoldout: true },
        { variantKey: "treatment", weight: 50, isHoldout: false, blockKey: "pair" },
      ],
    } as const;
    const shared = {
      ...profile,
      experiments: [...(profile["experiments"] as unknown[]), second],
    };
    expect(parseConvertProfile(shared).ok).toBe(true);
    const form = experimentFormFromEntry(second);

    const renamed = accepted(buildExperiment(shared, { ...form, name: "Second renamed" }));
    expect(renamed["blocks"]).toEqual(profile["blocks"]);
    expect(renamed["blocks"]).toContainEqual(
      expect.objectContaining({ key: "pair", experimentKey: "checkout-pair" }),
    );
    expect(renamed["experiments"]).toContainEqual({ ...second, name: "Second renamed" });

    const taken = {
      ok: false,
      message:
        "Block pair is already bound to experiment checkout-pair. Choose another block or unbind it first.",
    };
    expect(buildExperiment(shared, { ...form, status: "running" })).toEqual(taken);
    // A new binding is refused even for a draft.
    expect(buildExperiment(profile, { ...experimentDefaults, blockKey: "pair" })).toEqual(taken);
  });

  const withBundle = (bundle: Record<string, unknown>) => ({
    ...profile,
    blocks: (profile["blocks"] as Record<string, unknown>[]).map((block) =>
      block["key"] === "cart-offer"
        ? { ...block, currencyCode: "KWD", cartTransformBundles: [bundle] }
        : block,
    ),
  });

  it("keeps bundle settings the offer form does not show", () => {
    const form = {
      ...offerDefaults,
      blockKey: "cart-offer",
      mode: "bundle",
      parentVariantId: "tea-set",
      title: "New title",
      components: "teapot",
    } as const;
    const simple = {
      type: "lines_merge",
      parentVariantId: "tea-set",
      title: "Tea set",
      components: [{ variantId: "teapot", quantity: 1 }],
      maxBundlesPerOrder: 2,
    };
    const advanced: Record<string, unknown>[] = [
      {
        ...simple,
        fixedBundlePriceCents: 2150,
        components: [{ variantId: "teapot", quantity: 3 }],
      },
      { ...simple, fixedBundlePriceCents: 2150 },
      { ...simple, components: [{ variantId: "teapot", quantity: 3 }] },
      { ...simple, components: undefined, mixAndMatch: { tags: ["tea"], quantity: 2 } },
      {
        type: "line_expand",
        parentVariantId: "tea-set",
        components: [{ merchandiseId: "teapot", quantity: 1, weightBps: 10000 }],
      },
    ];
    for (const bundle of advanced) {
      const before = withBundle(bundle);
      const parsed = parseConvertProfile(before);
      expect(parsed.ok ? [] : parsed.errors).toEqual([]);
      expect(buildOffer(before, form)).toEqual({
        ok: false,
        message:
          "Bundle tea-set uses advanced pricing or quantities. Edit it in Source JSON to avoid losing those settings.",
      });
    }

    const discounted = withBundle({ ...simple, discountPercent: 5 });
    expect(savedBundle(accepted(buildOffer(discounted, form)))).toEqual([
      { ...simple, title: "New title", discountPercent: 10 },
    ]);
    expect(savedBundle(accepted(buildOffer(discounted, { ...form, discountPercent: "" })))).toEqual(
      [{ ...simple, title: "New title" }],
    );
  });

  it("sends the updated profile to the editor pipeline", () => {
    const update = vi.fn<(text: string) => void>();
    mount(<GuidedBuilders profileText={profileText} locked={false} onUpdateProfile={update} />);
    act(() => button("Add placement").click());
    selectTab("Experiments");
    enter("Variant weight", "25");
    expect(shown()).toContain("Comparison group weight 75%");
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
    expect(markup.match(/data-variant="primary"/g)).toHaveLength(1);
    expect(markup.match(/>Validate</g)).toHaveLength(1);
    expect(markup).toContain(`<code class="digest">${digest}</code>`);
    expect(markup).toContain("Guided builders");
  });

  it("opens the plan for a guided save and syncs the source view with the URL", async () => {
    vi.useFakeTimers();
    try {
      const digest = "a".repeat(64);
      const plan: ProfileDiffPlan = {
        valid: true,
        validationErrors: [],
        hasChanges: true,
        currentDigest: digest,
        desiredDigest: "b".repeat(64),
        summary: { added: 1, updated: 0, removed: 0, unchanged: 6 },
        changes: [{ domain: "promoPlacements", key: "new-promo", action: "add" }],
      };
      vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(Response.json(plan)));
      mount(
        <Editor
          initialProfile={profileText}
          baselinePlan={{ ...plan, hasChanges: false, changes: [] }}
          currentVersion={1}
          currentDigest={digest}
          applyEnabled
        />,
      );
      expect(button("Publish").disabled).toBe(true);
      act(() => button("Add placement").click());
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(shown()).toContain("Review changes before publishing.");
      expect(shown()).toContain("Added Promo placement");
      expect(container.querySelector(".entry details code")?.textContent).toBe("new-promo");
      expect(button("Publish").disabled).toBe(false);

      act(() => button("Source JSON").click());
      expect(window.location.search).toBe("?view=source");
      expect(container.querySelector("#source-editor")!.hasAttribute("hidden")).toBe(false);
      act(() => button("Hide Source JSON").click());
      expect(window.location.search).toBe("");
      expect(container.querySelector("#source-editor")!.hasAttribute("hidden")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

function Harness({ initial, onText }: { initial: string; onText: (text: string) => void }) {
  const [text, setText] = useState(initial);
  return (
    <GuidedBuilders
      profileText={text}
      locked={false}
      onUpdateProfile={(next) => {
        setText(next);
        onText(next);
      }}
    />
  );
}
const panel = () => {
  const visible = container.querySelector<HTMLElement>("[role=tabpanel]:not([hidden])")!;
  return {
    field: (label: string) => {
      const match = [...visible.querySelectorAll("label")].find((node) =>
        node.textContent?.startsWith(label),
      );
      if (!match) throw new Error("No field " + label);
      return match.querySelector<HTMLInputElement>("input, select")!;
    },
    press: (name: string) => {
      const match = [...visible.querySelectorAll("button")].find(
        (b) =>
          b.textContent === name ||
          (name === "Publish" && /^Publish \d+ changes?$/.test(b.textContent ?? "")),
      );
      if (!match) throw new Error("No button " + name);
      act(() => match.click());
    },
  };
};
const type = (field: HTMLInputElement, value: string) =>
  act(() => {
    const select = field instanceof HTMLSelectElement;
    const proto = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
  });

describe("editing existing entries", () => {
  type Entry = Record<string, unknown>;
  type Collection = "promoPlacements" | "surveys" | "experiments";
  const base = readDraft(profileText)!;
  const withEntry = (collection: Collection, entry: Entry) => ({
    ...base,
    [collection]: [
      ...(base[collection] as Entry[]).filter((item) => item["key"] !== entry["key"]),
      entry,
    ],
  });
  const find = (profile: Entry, collection: Collection, key: unknown) =>
    (profile[collection] as Entry[]).find((item) => item["key"] === key)!;

  const overlay: Entry = {
    kind: "promo_overlay",
    key: "vip_overlay",
    enabled: false,
    experimentKey: "studio-edit",
    heading: "Join the list",
    body: "Early access to new glazes.",
    badge: "VIP",
    ctaLabel: "See more",
    ctaHref: "/pages/vip",
    targeting: { countries: ["US"], includePathPrefixes: ["/collections"] },
    frequency: { cooldownHours: 24, maxImpressions: 3 },
    triggers: [{ type: "cart_value", minCents: 5000 }, { type: "exit_intent" }],
    leadCapture: {
      channels: ["sms", "email"],
      consentRequired: true,
      consentText: "I agree.",
      privacyPolicyHref: "/policies/privacy",
      campaignsWebhookSlotRef: "custody:convert/campaigns",
    },
    incentive: { couponCode: "VIP10", label: "10% off" },
  };
  const bar: Entry = {
    kind: "promo_bar",
    key: "winter-bar",
    enabled: true,
    experimentKey: "studio-edit",
    currencyCode: "JPY",
    locale: "ja-JP",
    dismissible: true,
    ctaLabel: "Shop",
    ctaHref: "/collections/winter",
    targeting: { countries: ["JP"], pathPrefixes: ["/collections"] },
    messages: ["One", "Two", "Three", "Four"],
    completedMessage: "Unlocked",
    freeShippingThresholdCents: 8000,
    countdown: {
      mode: "fixed",
      endsAtIso: "2027-01-11T00:00:42Z",
      onExpire: "show_expired_message",
      expiredMessage: "Ended",
    },
  };
  const survey: Entry = {
    key: "post-delivery",
    enabled: false,
    slot: "order_status_after_details",
    prompt: "How did you hear about us?",
    questionType: "multi_response",
    maxSelections: 2,
    options: [
      { key: "search", label: "Search" },
      { key: "social", label: "Social media" },
      { key: "friend", label: "Friend, family or colleague" },
    ],
    followUpQuestions: [{ parentOptionKey: "social", prompt: "Which app?", allowFreeText: true }],
    allowOther: true,
    otherLabel: "Somewhere else",
    excludeOrderTags: ["wholesale"],
    targetCountries: ["US"],
    targetProductIds: ["teapot"],
    incentive: { couponCode: "THANKS10", label: "10% off", autoApply: true },
  };
  const multiArm: Entry = {
    key: "three-way",
    name: "Three way",
    surface: "landing_page",
    slot: "featured",
    status: "paused",
    guardrails: { minExposuresPerArm: 500, minWinProbability: 0.9 },
    winnerVariantKey: "b",
    variants: [
      { variantKey: "control", weight: 34, isHoldout: true },
      { variantKey: "a", weight: 33, isHoldout: false },
      { variantKey: "b", weight: 33, isHoldout: false },
    ],
  };

  it("round-trips every saved entry through its form without changing the profile", () => {
    const cases: [Collection, Entry, (profile: Entry) => Built][] = [
      ...[overlay, bar, ...(base["promoPlacements"] as Entry[])].map(
        (entry): [Collection, Entry, (p: Entry) => Built] => [
          "promoPlacements",
          entry,
          (p) => buildPromo(p, promoFormFromEntry(entry)),
        ],
      ),
      ...[survey, ...(base["surveys"] as Entry[])].map(
        (entry): [Collection, Entry, (p: Entry) => Built] => [
          "surveys",
          entry,
          (p) => buildSurvey(p, surveyFormFromEntry(entry)),
        ],
      ),
      ...[multiArm, ...(base["experiments"] as Entry[])].map(
        (entry): [Collection, Entry, (p: Entry) => Built] => [
          "experiments",
          entry,
          (p) => buildExperiment(p, experimentFormFromEntry(entry)),
        ],
      ),
    ];
    for (const [collection, entry, build] of cases) {
      const profile = withEntry(collection, entry);
      const before = parseConvertProfile(profile);
      const after = parseConvertProfile(accepted(build(profile)));
      if (!before.ok || !after.ok) throw new Error("Invalid fixture " + String(entry["key"]));
      const strip = (value: typeof before.value) => ({
        ...value,
        // An omitted type and an explicit single_choice are the same canonical survey.
        surveys: value.surveys.map((s) => ({
          ...s,
          questionType: s.questionType ?? "single_choice",
        })),
      });
      expect(strip(after.value), String(entry["key"])).toEqual(strip(before.value));
    }
  });

  it("changes only the heading of a disabled overlay", () => {
    const saved = find(base, "promoPlacements", "tableware-restock");
    const next = accepted(
      buildPromo(base, { ...promoFormFromEntry(saved), heading: "Back in stock soon" }),
    );
    expect(find(next, "promoPlacements", "tableware-restock")).toEqual({
      ...saved,
      heading: "Back in stock soon",
    });
    const edited = accepted(
      buildPromo(withEntry("promoPlacements", overlay), {
        ...promoFormFromEntry(overlay),
        heading: "Join the studio list",
      }),
    );
    expect(find(edited, "promoPlacements", "vip_overlay")).toEqual({
      ...overlay,
      heading: "Join the studio list",
    });
    // Fields this schema version does not know are carried through untouched.
    const unknown = { ...overlay, frequencyCap: { perDay: 1 }, theme: "dark" };
    const carried = buildPromo(withEntry("promoPlacements", unknown), {
      ...promoFormFromEntry(unknown),
      heading: "Join the studio list",
    });
    expect(carried.ok && find(carried.profile, "promoPlacements", "vip_overlay")).toEqual({
      ...unknown,
      heading: "Join the studio list",
    });
  });

  it("never re-enables a placement when enabled is omitted", () => {
    const { enabled: _enabled, ...form } = promoFormFromEntry(overlay);
    const profile = withEntry("promoPlacements", overlay);
    const omitted = accepted(buildPromo(profile, form));
    expect(find(omitted, "promoPlacements", "vip_overlay")["enabled"]).toBe(false);
    const enabled = accepted(buildPromo(profile, { ...form, enabled: true }));
    expect(find(enabled, "promoPlacements", "vip_overlay")["enabled"]).toBe(true);
  });

  it("changes only message 1 of a four message bar and clears only blank fields", () => {
    const profile = withEntry("promoPlacements", bar);
    const form = promoFormFromEntry(bar);
    expect(form.freeShippingThreshold).toBe("8000");
    const next = accepted(buildPromo(profile, { ...form, message: "Uno" }));
    expect(find(next, "promoPlacements", "winter-bar")).toEqual({
      ...bar,
      messages: ["Uno", "Two", "Three", "Four"],
    });
    const cleared = accepted(
      buildPromo(profile, {
        ...form,
        completedMessage: "",
        freeShippingThreshold: "",
        countdown: "none",
      }),
    );
    const {
      completedMessage: _completed,
      freeShippingThresholdCents: _threshold,
      countdown: _countdown,
      ...rest
    } = bar;
    expect(find(cleared, "promoPlacements", "winter-bar")).toEqual(rest);
  });

  it("refuses to turn a bar into an overlay or the reverse", () => {
    expect(buildPromo(base, { ...promoDefaults, key: "tableware-restock" })).toEqual({
      ok: false,
      message:
        "Key tableware-restock already exists as a promo overlay. Pick a new key or edit the existing placement.",
    });
  });

  it("keeps unexposed survey fields and the option key when a label changes", () => {
    const profile = withEntry("surveys", survey);
    const form = surveyFormFromEntry(survey);
    const next = accepted(
      buildSurvey(profile, {
        ...form,
        optionRows: [
          ...form.optionRows!.map((row) =>
            row.key === "social" ? { ...row, label: "Social & Creators" } : row,
          ),
          { label: "Trade show" },
        ],
      }),
    );
    expect(find(next, "surveys", "post-delivery")).toEqual({
      ...survey,
      options: [
        { key: "search", label: "Search" },
        { key: "social", label: "Social & Creators" },
        { key: "friend", label: "Friend, family or colleague" },
        { key: "trade-show", label: "Trade show" },
      ],
    });
  });

  it("refuses to leave a selection limit above the options that remain", () => {
    const { followUpQuestions: _followUps, ...plainSurvey } = survey;
    const four: Entry = {
      ...plainSurvey,
      allowOther: false,
      maxSelections: 4,
      options: ["search", "social", "friend", "podcast"].map((key) => ({ key, label: key })),
    };
    const profile = withEntry("surveys", four);
    const form = surveyFormFromEntry(four);
    expect(buildSurvey(profile, { ...form, optionRows: form.optionRows!.slice(0, 2) })).toEqual({
      ok: false,
      message:
        "Max selections is 4, which exceeds the 2 available choices. Keep more options or update max selections in the Surveys editor.",
    });
    const next = accepted(buildSurvey(profile, { ...form, prompt: "Where from?" }));
    expect(find(next, "surveys", "post-delivery")).toEqual({ ...four, prompt: "Where from?" });
  });

  it("matches comma-separated labels to saved option keys", () => {
    const next = accepted(
      buildSurvey(base, {
        ...surveyDefaults,
        key: "discovery",
        options: "SEARCH, Search ads, Social posts, Friend or family",
      }),
    );
    expect(find(next, "surveys", "discovery")["options"]).toEqual([
      { key: "search", label: "SEARCH" },
      { key: "search-ads", label: "Search ads" },
      { key: "social", label: "Social posts" },
      { key: "referral", label: "Friend or family" },
    ]);
  });

  it("drops options for open questions but refuses to orphan a follow-up", () => {
    const { followUpQuestions: _followUps, ...plainSurvey } = survey;
    const next = accepted(
      buildSurvey(withEntry("surveys", plainSurvey), {
        ...surveyFormFromEntry(plainSurvey),
        questionType: "nps",
        couponCode: "",
      }),
    );
    const saved = find(next, "surveys", "post-delivery");
    for (const field of ["options", "maxSelections", "incentive"])
      expect(saved).not.toHaveProperty(field);
    expect(saved["excludeOrderTags"]).toEqual(["wholesale"]);
    expect(
      buildSurvey(withEntry("surveys", survey), {
        ...surveyFormFromEntry(survey),
        questionType: "nps",
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("depends on the answer “Social media”"),
    });
  });

  it("keeps guardrails and custom arms, and reweights standard experiments in place", () => {
    const next = accepted(
      buildExperiment(withEntry("experiments", multiArm), {
        ...experimentFormFromEntry(multiArm),
        name: "Renamed",
        treatmentWeight: "10",
      }),
    );
    expect(find(next, "experiments", "three-way")).toEqual({ ...multiArm, name: "Renamed" });

    const saved = {
      ...find(base, "experiments", "checkout-pair"),
      guardrails: { minExposuresPerArm: 9 },
    };
    const reweighted = accepted(
      buildExperiment(withEntry("experiments", saved), {
        ...experimentFormFromEntry(saved),
        treatmentWeight: "20",
      }),
    );
    expect(find(reweighted, "experiments", "checkout-pair")).toEqual({
      ...saved,
      variants: [
        { variantKey: "control_holdout", weight: 80, isHoldout: true, blockKey: "baseline" },
        { variantKey: "treatment", weight: 20, isHoldout: false, blockKey: "pair" },
      ],
    });
  });

  it("asks before switching tabs and retains unsaved builder input", () => {
    const update = vi.fn<(text: string) => void>();
    mount(<Harness initial={profileText} onText={update} />);
    type(panel().field("Placement key"), "unfinished");
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    selectTab("Surveys");
    expect(window.confirm).toHaveBeenCalledTimes(1);
    expect(panel().field("Placement key").value).toBe("unfinished");
    selectTab("Surveys");
    expect(button("Surveys").getAttribute("aria-selected")).toBe("true");
    selectTab("Promos");
    expect(panel().field("Placement key").value).toBe("unfinished");
    expect(update).not.toHaveBeenCalled();
  });

  it("loads the selected entry in Edit existing and saves only the shown change", () => {
    const update = vi.fn<(text: string) => void>();
    mount(<Harness initial={profileText} onText={update} />);
    panel().press("Edit existing");
    expect(panel().field("Message").value).toBe("Free shipping on the studio collection");
    type(panel().field("Existing placement"), "tableware-restock");
    expect(panel().field("Off").checked).toBe(false);
    expect(panel().field("Scroll depth (%)").value).toBe("60");
    type(panel().field("Heading"), "Back soon");
    panel().press("Update placement");
    const saved = find(base, "promoPlacements", "tableware-restock");
    expect(
      find(JSON.parse(update.mock.lastCall![0]), "promoPlacements", "tableware-restock"),
    ).toEqual({ ...saved, heading: "Back soon" });

    selectTab("Surveys");
    panel().press("Edit existing");
    expect(container.querySelector(".option-rows")?.textContent).toContain("social");
    type(panel().field("Option 2"), "Social & Creators");
    panel().press("Add answer");
    type(panel().field("Option 5"), "Podcast");
    panel().press("Update survey");
    expect(find(JSON.parse(update.mock.lastCall![0]), "surveys", "discovery")["options"]).toEqual([
      { key: "search", label: "Search" },
      { key: "social", label: "Social & Creators" },
      { key: "referral", label: "Friend or family" },
      { key: "newsletter", label: "Newsletter" },
      { key: "podcast", label: "Podcast" },
    ]);
  });

  it("keeps the saved block of a cart experiment edited in the UI", () => {
    const update = vi.fn<(text: string) => void>();
    mount(<Harness initial={profileText} onText={update} />);
    selectTab("Experiments");
    panel().press("Edit existing");
    type(panel().field("Existing experiment"), "cart-pair");
    type(panel().field("Name"), "Cart test");
    panel().press("Update experiment");
    expect(find(JSON.parse(update.mock.lastCall![0]), "experiments", "cart-pair")).toEqual({
      ...find(base, "experiments", "cart-pair"),
      name: "Cart test",
    });
  });

  it("does not overwrite an existing key from Create new, and edits what it just added", () => {
    const update = vi.fn<(text: string) => void>();
    mount(<Harness initial={profileText} onText={update} />);
    type(panel().field("Placement key"), "studio-weekend-shipping");
    expect(shown()).toContain("Key studio-weekend-shipping already exists.");
    expect(button("Add placement").disabled).toBe(true);
    type(panel().field("Placement key"), "spring-bar");
    panel().press("Add placement");
    expect(panel().field("Existing placement").value).toBe("spring-bar");
    expect(shown()).not.toContain("already exists");
  });

  it("reloads the form when its entry changes in Source JSON", () => {
    mount(<GuidedBuilders profileText={profileText} locked={false} onUpdateProfile={vi.fn()} />);
    panel().press("Edit existing");
    const changed = profileText.replace("Free shipping on the studio collection", "From source");
    mount(<GuidedBuilders profileText={changed} locked={false} onUpdateProfile={vi.fn()} />);
    expect(panel().field("Message").value).toBe("From source");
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

  it("labels variants in the cart and keeps the full id for matching", () => {
    const id = "gid://shopify/ProductVariant/9100000000023";
    const offered = "gid://shopify/ProductVariant/9100000000024";
    const rule = giftRule.rules[0]!;
    const ruleset: Ruleset = {
      ...giftRule,
      rules: [
        {
          ...rule,
          conditions: [{ type: "cart_contains_variant", operator: "any", variantIds: [id] }],
          action: { type: "static_variants", variantIds: [offered, "linen-towel"] },
        },
        { ...rule, id: "related", action: { type: "copurchase" } },
      ],
    };
    mount(
      <Sandbox
        rulesets={[ruleset]}
        catalogItems={collectCatalogItems([ruleset])}
        isPreview={false}
      />,
    );
    const item = control<HTMLSelectElement>("Cart item");
    expect(item.value).toBe(id);
    expect(item.selectedOptions[0]!.textContent).toBe("Product variant 1");
    expect(shown()).toContain(
      "When cart includes the selected variant, recommend 2 selected products (names unavailable)",
    );
    expect(shown()).toContain("recommend co-purchase recommendations");
    expect(outputs()[0]).toContain("a selected product (name unavailable)");
    expect(offeredVariants(0)).toContain(offered);
  });

  it("shortens whole Shopify ids only", () => {
    const odd = "gid://shopify/ProductVariant/123abc";
    const id = "gid://shopify/ProductVariant/123";
    for (const kept of [odd, id + "-4", id + "_4", id + "/4", id + "?a=1", "x" + id])
      expect(shortenIds(kept)).toBe(kept);
    expect(shortenIds(`(cart includes variants ${id}, ${odd} or ${id})`)).toBe(
      `(cart includes variants #123, ${odd} or #123)`,
    );
    expect(collectCatalogItems([{ variantIds: [odd, id] }]).map(({ label }) => label)).toEqual([
      "Product variant 1",
      "Product variant 2",
    ]);
  });

  it("keeps the default mug behaviour", () => {
    const html = renderToStaticMarkup(<Sandbox rulesets={sample.rulesets} />);
    expect(html).toContain("Stoneware mug ($25.00)");
    mount(<Sandbox rulesets={sample.rulesets} catalogItems={catalog} />);
    expect(control<HTMLSelectElement>("Cart item").value).toBe("stoneware-mug");
    expect(control<HTMLInputElement>("Quantity").value).toBe("2");
    enter("Quantity", "1");
    expect(offeredVariants(0)).toContain("coaster-set");
    enter("Country", "CA");
    expect(outputs()[0]).toMatch(/No match/);
  });

  it("starts from a workspace variant outside preview", () => {
    mount(<Sandbox rulesets={sample.rulesets} catalogItems={catalog} isPreview={false} />);
    expect(control<HTMLSelectElement>("Cart item").value).toBe(catalog[0]!.variantId);
    expect(shown()).toContain("Cart to check");
    expect(shown()).toContain("Prices here are for testing only.");
    enter("Country", "CA");
    expect(outputs()[0]).toBe(
      "No match for this simulated cart. Try a different item, quantity, price, or country.",
    );
  });

  it("keeps the mug outside preview when the workspace has no variants", () => {
    mount(<Sandbox rulesets={sample.rulesets} isPreview={false} />);
    expect(control<HTMLSelectElement>("Cart item").value).toBe("stoneware-mug");
  });

  it("evaluates rulesets against a selected workspace item and price", () => {
    mount(<Sandbox rulesets={[...sample.rulesets, giftRule]} catalogItems={catalog} />);
    expect(outputs()[2]).toMatch(/No match/);
    enter("Cart item", "teapot");
    expect(offeredVariants(2)).toContain("tea-towel");
    enter("Unit price", "10");
    expect(shown()).toContain("Subtotal $20.00");
    expect(outputs()[0]).toMatch(/No match/);
    enter("Unit price", "30");
    expect(offeredVariants(0)).toContain("linen-towel");
    enter("Cart item", "custom");
    expect(shown()).toContain("Enter a variant ID without spaces.");
    enter("Custom variant ID", "teapot");
    expect(offeredVariants(2)).toContain("tea-towel");

    // Clearing the editable unit price then switching back to the fixed-price mug restores validity.
    enter("Unit price", "");
    expect(shown()).toContain("Enter a unit price");
    enter("Cart item", "stoneware-mug");
    expect(shown()).toContain("Subtotal $50.00");
    expect(offeredVariants(0)).toContain("linen-towel");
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
    expect(offeredVariants(0)).toContain("tea-strainer");
  });
});
