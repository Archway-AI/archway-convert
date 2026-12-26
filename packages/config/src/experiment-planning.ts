import { isValidUuid, type DbClient } from "@archwayai/convert-db";
import {
  computeExperimentLiftWasm,
  computeNetMarginLiftWasm,
  type NetMarginArm,
  type ConvertKernel,
  type ExperimentVariant,
  type LiftArm,
  type LiftInput,
} from "@archwayai/convert-rules-engine";
import { z } from "zod";
import { currencyDigitsOrUndefined } from "./currency.ts";

export const DEFAULT_MIN_EXPOSURES_PER_ARM = 100;
export const DEFAULT_MIN_CONVERSIONS_PER_ARM = 10;
export const DEFAULT_MIN_WIN_PROBABILITY = 0.95;

const probability = z.number().gt(0).lt(1);
export const SampleSizeSchema = z
  .strictObject({
    tenantId: z.string().refine(isValidUuid).toLowerCase(),
    baselineRate: probability,
    mdeRelative: z.number().positive().optional(),
    mdeAbsolute: probability.optional(),
    alpha: probability.optional(),
    power: z.number().gt(0.5).lt(1).optional(),
    controlWeight: z.number().positive().optional(),
    treatmentWeight: z.number().positive().optional(),
    dailyTraffic: z.int().positive().optional(),
  })
  .refine(({ baselineRate: p, mdeRelative: r, mdeAbsolute: a, alpha = 0.05, power = 0.8 }) => {
    if ((r === undefined) === (a === undefined)) return false;
    const q = p + (a ?? p * r!);
    return p < q && q < 1 && alpha < power;
  })
  .transform(({ tenantId, mdeAbsolute, mdeRelative, ...rest }) => ({
    tenantId,
    input:
      mdeAbsolute === undefined ? { ...rest, mdeRelative: mdeRelative! } : { ...rest, mdeAbsolute },
  }));

interface ProfitEvidence {
  currencyCode: string;
  minWinProbability: number;
  error: string | null;
  arms: (Omit<NetMarginArm, "currencyCode" | "weight"> & { isHoldout: boolean })[];
}

function profitChecks(kernel: ConvertKernel, evidence: ProfitEvidence, arms: LiftArm[]) {
  const { currencyCode, minWinProbability, error } = evidence;
  const blocked = (reason: string) =>
    arms.slice(1).map(() => ({
      currencyCode,
      incrementalCents: null,
      probability: null,
      reason,
    }));
  if (error) return blocked(error);
  if (currencyDigitsOrUndefined(currencyCode) === undefined || evidence.arms.length !== arms.length)
    return blocked("profit_mismatch");
  const matched: NetMarginArm[] = [];
  for (const arm of arms) {
    const row = evidence.arms.find((item) => item.variantKey === arm.variantKey);
    if (!row) return blocked("profit_mismatch");
    const { isHoldout, ...ledger } = row;
    if (
      isHoldout !== (arm === arms[0]) ||
      ledger.exposures !== arm.exposures ||
      ledger.orders !== arm.orders
    )
      return blocked("profit_mismatch");
    matched.push({ ...ledger, currencyCode, weight: arm.weight });
  }
  try {
    const result = computeNetMarginLiftWasm(kernel, {
      control: matched[0]!,
      treatments: matched.slice(1),
      guardrails: { minWinProbability },
    });
    return result.treatments.map((metrics) => {
      const incrementalCents = metrics.projectedIncrementalNetProfitCents;
      const winProbability = metrics.probNetProfitPositive;
      // A smaller loss is still a loss. Require both a positive contribution and a positive lift.
      const reason =
        incrementalCents === null || incrementalCents <= 0 || metrics.netContributionCents <= 0
          ? "profit_not_positive"
          : !metrics.guardrailsPassed ||
              winProbability === null ||
              winProbability < minWinProbability
            ? "profit_uncertain"
            : null;
      return { currencyCode, incrementalCents, probability: winProbability, reason };
    });
  } catch {
    // Never fall back to conversion-only promotion on unsafe totals or a failed margin calculation.
    return blocked("profit_unavailable");
  }
}

export interface ExperimentDefinition {
  profit_evidence?: ProfitEvidence | null;
  variants_json: ExperimentVariant[];
  guardrails_json: NonNullable<LiftInput["guardrails"]>;
}

export function evaluateExperiment(
  kernel: ConvertKernel,
  e: ExperimentDefinition,
  arm: (variant: ExperimentVariant) => LiftArm,
) {
  const variants = e.variants_json.filter((v) => v.weight > 0);
  const baseline = variants.find((v) => v.isHoldout) ?? variants[0];
  if (!baseline || variants.length < 2) return [];
  const control = arm(baseline);
  const treatments = variants.filter((v) => v !== baseline && !v.isHoldout).map(arm);
  if (treatments.length === 0) return [];
  const rawGuardrails = e.guardrails_json ?? {};
  const effectiveGuardrails: NonNullable<LiftInput["guardrails"]> = {
    minExposuresPerArm: rawGuardrails.minExposuresPerArm ?? DEFAULT_MIN_EXPOSURES_PER_ARM,
    minConversionsPerArm: rawGuardrails.minConversionsPerArm ?? DEFAULT_MIN_CONVERSIONS_PER_ARM,
    minWinProbability: rawGuardrails.minWinProbability ?? DEFAULT_MIN_WIN_PROBABILITY,
  };
  const result = computeExperimentLiftWasm(kernel, {
    control,
    treatments,
    guardrails: effectiveGuardrails,
  });
  const checks = e.profit_evidence
    ? profitChecks(kernel, e.profit_evidence, [control, ...treatments])
    : undefined;
  return result.treatments.map((metrics, index) => {
    const treatment = treatments[index]!;
    const guardrailReasons = [...metrics.guardrailReasons];
    // The kernel reports sample quality separately from the caller's decision threshold.
    if (!control.exposures || !treatment.exposures) guardrailReasons.push("missing_exposures");
    const minimum = effectiveGuardrails.minWinProbability!;
    if (metrics.bayesianWinProbability < minimum)
      guardrailReasons.push("below_min_win_probability");
    const profit = checks?.[index];
    if (profit?.reason) guardrailReasons.push(profit.reason);
    const decision = {
      ...(profit ? { profit } : {}),
      controlVariantKey: control.variantKey,
      treatmentVariantKey: treatment.variantKey,
      bayesianWinProbability: metrics.bayesianWinProbability,
      guardrailsPassed: metrics.guardrailsPassed && guardrailReasons.length === 0,
      guardrailReasons,
      srmWarning: result.srmDetected,
      srmPValue: result.srmPValue,
    };
    return { control, treatment, result, metrics, decision };
  });
}

export async function promotionPlan(
  client: DbClient,
  kernel: ConvertKernel,
  tenantId: string,
  experimentKey: string,
  days = 30,
) {
  const {
    rows: [e],
  } = await client.query<ExperimentDefinition & { status: string }>(
    `select status,variants_json,guardrails_json,
            convert.experiment_profit_evidence(tenant_id,key,$3) as profit_evidence
       from convert.experiments where tenant_id=$1 and key=$2`,
    [tenantId, experimentKey, days],
  );
  if (!e) return null;
  const { rows } = await client.query<{ variant_key: string; exposures: number; orders: number }>(
    `select variant_key,count(*)::int as exposures,count(converted_at)::int as orders
     from convert.experiment_exposures where tenant_id=$1 and experiment_key=$2
     and exposed_at>=now()-make_interval(days=>$3) group by variant_key`,
    [tenantId, experimentKey, days],
  );
  const treatments = evaluateExperiment(kernel, e, ({ variantKey, weight }) => {
    const row = rows.find((r) => r.variant_key === variantKey);
    return {
      variantKey,
      weight,
      exposures: row?.exposures ?? 0,
      orders: row?.orders ?? 0,
      accepts: 0,
      revenueCents: 0,
    };
  }).map(({ decision }) => decision);
  return {
    experimentKey,
    status: e.status,
    days,
    treatments,
    ...(e.profit_evidence ? { profitRequired: true } : {}),
  };
}
