import {
  computeSampleSizeWasm,
  type ConvertKernel,
  type SampleSizeResult,
} from "@archwayai/convert-rules-engine";
import { z } from "zod";
import {
  BlockSchema,
  ConvertProfileSchema,
  ExperimentSchema,
  scanForSecretsOrPii,
  type ConvertProfile,
  type ProfileBlock,
  type ProfileExperiment,
} from "./schema.ts";

/** Holdout-proof guardrails are stricter than the promotion defaults: the plan exists to prove lift, not hint at it. */
export const HOLDOUT_PROOF_MIN_CONVERSIONS_PER_ARM = 30;
export const HOLDOUT_PROOF_MIN_WIN_PROBABILITY = 0.95;
export const HOLDOUT_PROOF_DEFAULT_WEIGHT = 20;
export const HOLDOUT_PROOF_WEEK_DAYS = 7;

const KEY_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const probability = z.number().gt(0).lt(1);

const HoldoutProofInputSchema = z.strictObject({
  existingBlockKey: z.string().regex(KEY_SLUG_RE),
  // Only checkout surfaces accept a control_holdout block.
  surface: z.enum(["checkout", "thank_you", "order_status"]),
  slot: z.string().min(1).max(128),
  holdoutWeight: z.int().min(1).max(50).default(HOLDOUT_PROOF_DEFAULT_WEIGHT),
  baselineRate: probability,
  mdeRelative: z.number().positive(),
  /** Exposures per day reaching the slot, across both arms. */
  dailyTraffic: z.int().positive(),
  experimentKey: z.string().regex(KEY_SLUG_RE).optional(),
});

export type HoldoutProofPlanInput = z.input<typeof HoldoutProofInputSchema> & {
  readonly kernel: ConvertKernel;
  /** When given, the plan is merged into this profile and the result validated by `ConvertProfileSchema`. */
  readonly profile?: ConvertProfile | undefined;
};

export interface HoldoutProofPlan {
  readonly experimentKey: string;
  readonly holdoutBlockKey: string;
  readonly block: ProfileBlock;
  readonly experiment: ProfileExperiment;
  readonly sampleSize: SampleSizeResult;
  /**
   * Days of `dailyTraffic` until both arms can pass the guardrails: each arm, the holdout included, reaches
   * `minExposuresPerArm` and enough exposures to expect `minConversionsPerArm` conversions at the baseline rate.
   */
  readonly estimatedDays: number;
  /** True when the proof reads out inside the first week. */
  readonly fitsWeekOne: boolean;
  readonly profile?: ConvertProfile;
}

function derivedKey(base: string, suffix: string): string {
  const key = `${base}-${suffix}`;
  if (!KEY_SLUG_RE.test(key)) {
    throw new RangeError(
      `existingBlockKey is too long to derive "${suffix}" keys; pass experimentKey`,
    );
  }
  return key;
}

/**
 * A Week-1 Holdout Proof preset: a `control_holdout` block and a draft experiment that withholds an existing block
 * from `holdoutWeight`% of traffic (default 20/80), with guardrails that only pass once each arm has the sample the
 * kernel's power calculation requires. Pure: it reads only its input and returns config containing no secrets or PII.
 */
export function createHoldoutProofPlan(input: HoldoutProofPlanInput): HoldoutProofPlan {
  const { kernel, profile, ...rest } = input;
  const params = HoldoutProofInputSchema.parse(rest);
  // A standalone plan never passes through ConvertProfileSchema, so it gets the same secret/PII guard here.
  const leaks = scanForSecretsOrPii(params);
  if (leaks.length > 0) {
    throw new RangeError(`holdout proof input contains secrets or PII: ${leaks.join("; ")}`);
  }
  const experimentKey = params.experimentKey ?? derivedKey(params.existingBlockKey, "w1-holdout");
  const holdoutBlockKey = derivedKey(experimentKey, "control");
  const treatmentWeight = 100 - params.holdoutWeight;

  const sampleSize = computeSampleSizeWasm(kernel, {
    baselineRate: params.baselineRate,
    mdeRelative: params.mdeRelative,
    controlWeight: params.holdoutWeight,
    treatmentWeight,
    dailyTraffic: params.dailyTraffic,
  });
  // One per-arm minimum guards both arms, so it must be the larger arm's requirement: the smaller one would let the
  // larger arm pass under-powered.
  const minExposuresPerArm = Math.max(sampleSize.controlExposures, sampleSize.treatmentExposures);
  const perArmNeeded = Math.max(
    minExposuresPerArm,
    Math.ceil(HOLDOUT_PROOF_MIN_CONVERSIONS_PER_ARM / params.baselineRate),
  );
  // The smaller-weight arm is the last to get there. Exact integer ceil(needed * 100 / (traffic * weight)).
  const slowestWeight = BigInt(Math.min(params.holdoutWeight, treatmentWeight));
  const estimatedDays = Number(
    (BigInt(perArmNeeded) * 100n + BigInt(params.dailyTraffic) * slowestWeight - 1n) /
      (BigInt(params.dailyTraffic) * slowestWeight),
  );

  const block = BlockSchema.parse({
    key: holdoutBlockKey,
    blockType: "control_holdout",
    surface: params.surface,
    slot: params.slot,
    experimentKey,
    label: "Week-1 holdout proof",
  });
  const experiment = ExperimentSchema.parse({
    key: experimentKey,
    name: `Week-1 holdout proof: ${params.existingBlockKey}`.slice(0, 120),
    surface: params.surface,
    slot: params.slot,
    status: "draft",
    variants: [
      {
        variantKey: "control",
        weight: params.holdoutWeight,
        isHoldout: true,
        blockKey: holdoutBlockKey,
      },
      {
        variantKey: "treatment",
        weight: treatmentWeight,
        isHoldout: false,
        blockKey: params.existingBlockKey,
      },
    ],
    guardrails: {
      minExposuresPerArm,
      minConversionsPerArm: HOLDOUT_PROOF_MIN_CONVERSIONS_PER_ARM,
      minWinProbability: HOLDOUT_PROOF_MIN_WIN_PROBABILITY,
    },
  });

  const plan: HoldoutProofPlan = {
    experimentKey,
    holdoutBlockKey,
    block,
    experiment,
    sampleSize,
    estimatedDays,
    fitsWeekOne: estimatedDays <= HOLDOUT_PROOF_WEEK_DAYS,
  };
  if (profile === undefined) return plan;

  const existing = profile.blocks.find((b) => b.key === params.existingBlockKey);
  if (!existing) throw new RangeError(`profile has no block "${params.existingBlockKey}"`);
  if (existing.surface !== params.surface || existing.slot !== params.slot) {
    throw new RangeError(
      `block "${params.existingBlockKey}" renders on ${existing.surface}/${existing.slot}, not ${params.surface}/${params.slot}`,
    );
  }
  const merged = ConvertProfileSchema.parse({
    ...profile,
    blocks: [...profile.blocks, block],
    experiments: [...profile.experiments, experiment],
  });
  return { ...plan, profile: merged };
}
