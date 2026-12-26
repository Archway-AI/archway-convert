import { TriangleAlert } from "lucide-react";
import { WorkspaceLink } from "./app/workspace";

export function Metric({
  value,
  emptyAction,
}: {
  value: string | null;
  emptyAction?: { href: string; label: string };
}) {
  return (
    <>
      <strong className="kpi" data-kpi="">
        {value ?? "-"}
      </strong>
      {value === null && emptyAction && (
        <WorkspaceLink href={emptyAction.href}>{emptyAction.label}</WorkspaceLink>
      )}
    </>
  );
}

type Arm = readonly [completed: number, total: number];
const Z95 = 1.959963984540054;
const SRM_ALPHA = 0.001;

/** Complementary error function (Numerical Recipes erfcc), fractional error below 1.2e-7. */
function erfc(x: number) {
  const z = Math.abs(x);
  const t = 1 / (1 + z / 2);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

/** Wilson score interval; an arm with no exposures has an unknown rate, so [0, 1]. */
function wilson([completed, total]: Arm) {
  if (total === 0) return { rate: 0, low: 0, high: 1 };
  const rate = completed / total;
  const adjustment = (Z95 * Z95) / total;
  const center = (rate + adjustment / 2) / (1 + adjustment);
  const radius = (Z95 * Math.sqrt((rate * (1 - rate) + adjustment / 4) / total)) / (1 + adjustment);
  return { rate, low: center - radius, high: center + radius };
}

/** Pooled two-proportion z-test, matching crates/convert-kernel. */
function pooledP([ca, na]: Arm, [cb, nb]: Arm) {
  if (na === 0 || nb === 0) return null;
  const pooled = (ca + cb) / (na + nb);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / na + 1 / nb));
  if (se === 0) return 1;
  return erfc(Math.abs(cb / nb - ca / na) / se / Math.SQRT2);
}

/** Pearson chi-squared against the configured weights, one degree of freedom for two arms. */
function srm(arms: readonly Arm[], weights: readonly number[]) {
  const total = arms.reduce((sum, [, n]) => sum + n, 0);
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  if (total === 0 || weightSum <= 0) return false;
  const chiSquare = arms.reduce((sum, [, observed], i) => {
    const expected = (total * weights[i]!) / weightSum;
    if (expected <= 0) return observed === 0 ? sum : Infinity;
    return sum + (observed - expected) ** 2 / expected;
  }, 0);
  return erfc(Math.sqrt(chiSquare / 2)) < SRM_ALPHA;
}

export function compare(
  control: Arm,
  treatment: Arm,
  weights: readonly [number, number] = [50, 50],
) {
  const a = wilson(control),
    b = wilson(treatment);
  const lift = b.rate - a.rate;
  const low = lift - Math.hypot(b.rate - b.low, a.high - a.rate);
  const high = lift + Math.hypot(b.high - b.rate, a.rate - a.low);
  const status: "Traffic mismatch" | "Significant" | "Inconclusive" = srm(
    [control, treatment],
    weights,
  )
    ? "Traffic mismatch"
    : low > 0 || high < 0
      ? "Significant"
      : "Inconclusive";
  return {
    controlRate: a.rate * 100,
    treatmentRate: b.rate * 100,
    lift: lift * 100,
    low: low * 100,
    high: high * 100,
    pValue: pooledP(control, treatment),
    status,
  };
}

export function formatP(p: number | null) {
  if (p === null) return "-";
  return p < 0.001 ? "< 0.001" : p.toFixed(3);
}

/** Percent position on a 7%-per-pp scale centred at zero, clamped to the plot. */
const at = (value: number) => Math.min(100, Math.max(0, 50 + value * 7));

export function ciBar(low: number, lift: number, high: number) {
  const left = at(low);
  return { left, width: at(high) - left, marker: at(lift) };
}

export function SrmCallout({ names }: { names: readonly string[] }) {
  if (!names.length) return null;
  const list =
    names.length === 1 ? names[0] : names.slice(0, -1).join(", ") + " and " + names.at(-1);
  return (
    <div className="warning">
      <TriangleAlert size={17} />
      Traffic split looks uneven in {list}. Check traffic weights before picking a winner.
    </div>
  );
}

const guardrailLabels: Record<string, string> = {
  profit_incomplete: "Supply costs and cumulative refunds for every attributed order",
  profit_stale: "Refresh outdated costs and refunds",
  profit_mismatch: "Check that order totals, currencies and experiment assignments match",
  profit_not_positive: "The variant must earn a profit and improve on control",
  profit_uncertain: "Chance to beat control on profit is still below the threshold",
  profit_unavailable: "Profit could not be calculated",
  srm_detected: "Traffic split does not match the set weights",
  missing_exposures: "Each version needs more visitors",
  insufficient_control_exposures: "Control needs more visitors",
  insufficient_treatment_exposures: "Variant needs more visitors",
  insufficient_control_conversions: "Control needs more orders",
  insufficient_treatment_conversions: "Variant needs more orders",
  below_min_win_probability: "Chance to beat control is still below the threshold",
};

export function formatGuardrail(reason: string) {
  const words = reason.replaceAll("_", " ");
  return guardrailLabels[reason] ?? words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatWinProbability(probability: number) {
  return (100 * probability).toFixed(1) + "% chance to beat control";
}
