import { computeSampleSizeWasm, loadConvertKernelWasm } from "@archwayai/convert-rules-engine";
import { describe, expect, it } from "vitest";
import {
  BlockSchema,
  ConvertProfileSchema,
  createHoldoutProofPlan,
  ExperimentSchema,
  HOLDOUT_PROOF_MIN_CONVERSIONS_PER_ARM,
  scanForSecretsOrPii,
  type ConvertProfile,
} from "../src/index.ts";

const kernel = await loadConvertKernelWasm(undefined, "wasm");

const base = {
  existingBlockKey: "thank-you-upsell",
  surface: "thank_you",
  slot: "thank_you_after_details",
  baselineRate: 0.08,
  mdeRelative: 0.25,
  dailyTraffic: 4000,
  kernel,
} as const;

function profileWithUpsell(): ConvertProfile {
  return ConvertProfileSchema.parse({
    schemaVersion: "1.0.0",
    host: { adapter: "shopify", deployment: "shopify" },
    blocks: [
      {
        key: "thank-you-upsell",
        surface: "thank_you",
        slot: "thank_you_after_details",
        blockType: "upsell_offer",
        heading: "Add a travel pouch?",
        variantIds: ["gid://shopify/ProductVariant/101"],
        ctaLabel: "Add in one click",
      },
    ],
  });
}

describe("createHoldoutProofPlan", () => {
  it("plans a 20/80 control_holdout experiment powered by the kernel's sample size", () => {
    const plan = createHoldoutProofPlan(base);
    const expected = computeSampleSizeWasm(kernel, {
      baselineRate: 0.08,
      mdeRelative: 0.25,
      controlWeight: 20,
      treatmentWeight: 80,
      dailyTraffic: 4000,
    });
    expect(plan.sampleSize).toEqual(expected);
    // The 20% holdout must itself reach the larger (treatment) arm's sample.
    const needed = Math.max(expected.treatmentExposures, Math.ceil(30 / 0.08));
    expect(plan.estimatedDays).toBe(Math.ceil((needed * 100) / (4000 * 20)));
    expect(plan.fitsWeekOne).toBe(plan.estimatedDays <= 7);
    expect(plan.experimentKey).toBe("thank-you-upsell-w1-holdout");
    expect(plan.block).toEqual(
      BlockSchema.parse({
        key: "thank-you-upsell-w1-holdout-control",
        blockType: "control_holdout",
        surface: "thank_you",
        slot: "thank_you_after_details",
        experimentKey: "thank-you-upsell-w1-holdout",
        label: "Week-1 holdout proof",
      }),
    );
    expect(ExperimentSchema.safeParse(plan.experiment).success).toBe(true);
    expect(plan.experiment).toMatchObject({
      status: "draft",
      surface: "thank_you",
      variants: [
        {
          variantKey: "control",
          weight: 20,
          isHoldout: true,
          blockKey: "thank-you-upsell-w1-holdout-control",
        },
        { variantKey: "treatment", weight: 80, isHoldout: false, blockKey: "thank-you-upsell" },
      ],
      guardrails: {
        minExposuresPerArm: Math.max(expected.controlExposures, expected.treatmentExposures),
        minConversionsPerArm: HOLDOUT_PROOF_MIN_CONVERSIONS_PER_ARM,
        minWinProbability: 0.95,
      },
    });
    expect(scanForSecretsOrPii(plan)).toEqual([]);
  });

  it("reports whether the proof reads out inside week one", () => {
    expect(createHoldoutProofPlan({ ...base, dailyTraffic: 100_000 }).fitsWeekOne).toBe(true);
    const slow = createHoldoutProofPlan({ ...base, dailyTraffic: 50 });
    expect(slow.fitsWeekOne).toBe(false);
    expect(slow.estimatedDays).toBeGreaterThan(7);
    const wide = createHoldoutProofPlan({ ...base, holdoutWeight: 50 });
    expect(wide.sampleSize.controlExposures).toBe(wide.sampleSize.treatmentExposures);
  });

  it("guards the larger arm's sample and needs both exposures and conversions to fit week one", () => {
    const plan = createHoldoutProofPlan(base);
    const { controlExposures, treatmentExposures } = plan.sampleSize;
    expect(treatmentExposures).toBeGreaterThan(controlExposures);
    expect(plan.experiment.guardrails?.minExposuresPerArm).toBe(treatmentExposures);
    // At the kernel's own estimate the holdout has only its own (smaller) sample, so the guardrail cannot pass yet.
    expect(plan.estimatedDays).toBeGreaterThan(plan.sampleSize.estimatedDays!);
    const holdoutAtReadout = (plan.estimatedDays * base.dailyTraffic * 20) / 100;
    expect(holdoutAtReadout).toBeGreaterThanOrEqual(treatmentExposures);

    // Exposure sample is tiny (huge MDE) but 30 conversions at a 0.1% baseline need 30,000 exposures per arm:
    // 30000 / (1000 * 50%) = 60 days, so it does not fit week one.
    const rare = createHoldoutProofPlan({
      ...base,
      baselineRate: 0.001,
      mdeRelative: 50,
      dailyTraffic: 1000,
      holdoutWeight: 50,
    });
    expect(rare.sampleSize.estimatedDays!).toBeLessThanOrEqual(7);
    expect(rare.estimatedDays).toBe(60);
    expect(rare.fitsWeekOne).toBe(false);
  });

  it("rejects secrets and PII in a standalone plan without a profile", () => {
    for (const slot of [
      "jane.doe@example.com",
      "call +1 (415) 555-0134",
      "sk_live_51HxAbCdEfGhIjKlMnOpQrSt",
    ]) {
      expect(() => createHoldoutProofPlan({ ...base, slot })).toThrow(/secrets or PII/);
    }
    // The same plan with a clean slot still builds.
    expect(createHoldoutProofPlan(base).block.slot).toBe(base.slot);
  });

  it("merges into a profile that passes ConvertProfileSchema", () => {
    const profile = profileWithUpsell();
    const plan = createHoldoutProofPlan({ ...base, profile });
    expect(plan.profile).toBeDefined();
    expect(ConvertProfileSchema.safeParse(plan.profile).success).toBe(true);
    expect(plan.profile!.blocks.map((b) => b.key)).toEqual([
      "thank-you-upsell",
      "thank-you-upsell-w1-holdout-control",
    ]);
    expect(plan.profile!.experiments.map((e) => e.key)).toEqual(["thank-you-upsell-w1-holdout"]);
    // The input profile is not mutated.
    expect(profile.experiments).toEqual([]);
    // Planning twice collides on keys instead of silently duplicating the experiment.
    expect(() => createHoldoutProofPlan({ ...base, profile: plan.profile })).toThrow(/duplicate/);
  });

  it("rejects unknown blocks, mismatched placement and invalid parameters", () => {
    const profile = profileWithUpsell();
    expect(() => createHoldoutProofPlan({ ...base, existingBlockKey: "missing", profile })).toThrow(
      /no block/,
    );
    expect(() => createHoldoutProofPlan({ ...base, slot: "other_slot", profile })).toThrow(
      /renders on/,
    );
    expect(() => createHoldoutProofPlan({ ...base, surface: "cart" as never })).toThrow();
    expect(() => createHoldoutProofPlan({ ...base, holdoutWeight: 0 })).toThrow();
    expect(() => createHoldoutProofPlan({ ...base, holdoutWeight: 51 })).toThrow();
    expect(() => createHoldoutProofPlan({ ...base, holdoutWeight: 12.5 })).toThrow();
    expect(() => createHoldoutProofPlan({ ...base, baselineRate: 1 })).toThrow();
    expect(() => createHoldoutProofPlan({ ...base, dailyTraffic: 0 })).toThrow();
    expect(() => createHoldoutProofPlan({ ...base, existingBlockKey: "x".repeat(120) })).toThrow(
      /too long/,
    );
    expect(
      createHoldoutProofPlan({ ...base, existingBlockKey: "x".repeat(120), experimentKey: "proof" })
        .holdoutBlockKey,
    ).toBe("proof-control");
  });
});
