/**
 * Net incremental profit and margin lift: the pure TS reference for the kernel's `compute_net_margin_lift_json`.
 *
 * Gross AOV/RPS lift rewards a promo that buys revenue at a loss. Each arm is scored on what the merchant keeps:
 * settled revenue (gross minus refunds) minus discount cost and item/GWP COGS, in exact integer minor units of one
 * currency. A treatment whose gross revenue or conversion rises while net contribution per exposure falls is
 * `valueDestroying` and fails its guardrails.
 *
 * This file repeats `crates/convert-kernel/src/net_margin.rs` operation for operation: every integer, boolean and
 * reason matches the kernel exactly, and floats agree to the last few ulps (`Math.exp` and `libm::exp` may differ by
 * one ulp). Prefer `computeNetMarginLiftWasm`; this reference backs it when the WASM kernel is unavailable.
 */

export interface NetMarginArm {
  readonly variantKey: string;
  /** ISO 4217 code. Every arm must share one currency. */
  readonly currencyCode: string;
  readonly weight?: number | undefined;
  readonly exposures: number;
  readonly orders: number;
  readonly grossRevenueCents: number;
  readonly refundedCents: number;
  readonly discountCostCents: number;
  /** Item and gift-with-purchase cost of goods. */
  readonly cogsCents: number;
  /**
   * Distinct exposed subjects with at least one settled order. `orders` counts transactions, so a repeat buyer makes
   * `orders` exceed this and may make it exceed `exposures`. When supplied it must satisfy
   * `convertingExposures <= exposures`, `convertingExposures <= orders`, and be zero exactly when `orders` is zero; it
   * is the conversion numerator and bounds the second moment. Omitted, it defaults to `orders` and the arm must keep
   * `orders <= exposures` (the pre-repeat-buyer contract).
   */
  readonly convertingExposures?: number | undefined;
  /** Sum over exposures of each exposure's squared net contribution; non-converting exposures add zero. */
  readonly sumSquaredNetContributionCents?: number | undefined;
}

export interface NetMarginGuardrails {
  readonly minExposuresPerArm?: number | undefined;
  readonly minConversionsPerArm?: number | undefined;
  /** Minimum `probNetProfitPositive` for a treatment to pass. */
  readonly minWinProbability?: number | undefined;
}

export interface NetMarginInput {
  readonly guardrails?: NetMarginGuardrails | undefined;
  /** Sample ratio mismatch significance threshold. Defaults to 0.001. */
  readonly srmAlpha?: number | undefined;
  readonly control: NetMarginArm;
  readonly treatments: readonly NetMarginArm[];
}

export interface NetMarginArmMetrics {
  readonly variantKey: string;
  readonly exposures: number;
  readonly orders: number;
  /** Distinct converting exposures: `convertingExposures` when supplied, otherwise `orders`. */
  readonly convertingExposures: number;
  /** convertingExposures / exposures: repeat purchases do not inflate it. */
  readonly conversionRate: number;
  /** Gross minus refunds; negative when refunds exceed gross. */
  readonly settledRevenueCents: number;
  /** Settled revenue minus discount cost minus COGS. */
  readonly netContributionCents: number;
  readonly grossRpsCents: number;
  readonly netProfitPerExposureCents: number;
  /** round(net * 10000 / settled), half away from zero; null unless settled revenue is positive. */
  readonly marginBps: number | null;
}

export type NetMarginGuardrailReason =
  | "srm_detected"
  | "value_destroying"
  | "missing_exposures"
  | "insufficient_control_exposures"
  | "insufficient_treatment_exposures"
  | "insufficient_control_conversions"
  | "insufficient_treatment_conversions"
  | "below_min_win_probability";

export interface NetMarginTreatmentMetrics extends NetMarginArmMetrics {
  readonly grossRpsLiftCents: number | null;
  /** Gross RPS lift in percent of control (12.5 means +12.5%). */
  readonly grossLiftPct: number | null;
  readonly conversionLiftAbs: number | null;
  readonly netProfitLiftCentsPerExposure: number | null;
  /** Net profit per exposure lift in percent of |control|. */
  readonly netProfitLiftPct: number | null;
  /** Treatment exposures times the net profit per exposure delta, exact and rounded half away from zero. */
  readonly projectedIncrementalNetProfitCents: number | null;
  /** Gross RPS or conversion rose while net profit per exposure fell. */
  readonly valueDestroying: boolean;
  /** Normal-approximation posterior probability that treatment net profit per exposure beats control. */
  readonly probNetProfitPositive: number | null;
  readonly varianceSource: "supplied" | "order_fallback" | null;
  readonly guardrailsPassed: boolean;
  readonly guardrailReasons: readonly NetMarginGuardrailReason[];
}

export interface NetMarginLiftResult {
  readonly currencyCode: string;
  readonly control: NetMarginArmMetrics;
  readonly treatments: readonly NetMarginTreatmentMetrics[];
  readonly srmDetected: boolean;
  readonly srmPValue: number | null;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const U64_LIMIT = 2 ** 64;
const SQRT_PI = 1.772453850905516;
const INVALID_INPUT = "Invalid net margin input";

interface Ledger {
  readonly settled: bigint;
  readonly net: bigint;
}

function fail(message: string): never {
  throw new Error(message);
}

const abs = (value: bigint) => (value < 0n ? -value : value);

function safe(value: bigint): bigint {
  if (abs(value) > MAX_SAFE) fail("Net margin amounts exceed safe integer range");
  return value;
}

/** Integer division rounded half away from zero; `den` is positive. */
export function divRoundHalfAwayFromZero(num: bigint, den: bigint): bigint {
  const quotient = num / den;
  const remainder = num % den;
  if (2n * abs(remainder) >= den) return quotient + (num > 0n ? 1n : num < 0n ? -1n : 0n);
  return quotient;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isU64 = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value < U64_LIMIT;
const isOptional = (value: unknown, check: (v: unknown) => boolean) =>
  value === undefined || value === null || check(value);
const isNumber = (value: unknown) => typeof value === "number";

// The serde shape: anything Rust would fail to deserialize is one generic error.
function checkShape(input: unknown): asserts input is NetMarginInput {
  if (!isRecord(input)) fail(INVALID_INPUT);
  const { guardrails, srmAlpha, control, treatments } = input;
  if (guardrails !== undefined) {
    if (!isRecord(guardrails)) fail(INVALID_INPUT);
    for (const key of ["minExposuresPerArm", "minConversionsPerArm"] as const) {
      if (guardrails[key] !== undefined && !isU64(guardrails[key])) fail(INVALID_INPUT);
    }
    if (!isOptional(guardrails.minWinProbability, isNumber)) fail(INVALID_INPUT);
  }
  if (!isOptional(srmAlpha, isNumber)) fail(INVALID_INPUT);
  if (!Array.isArray(treatments)) fail(INVALID_INPUT);
  for (const arm of [control, ...treatments]) {
    if (
      !isRecord(arm) ||
      typeof arm.variantKey !== "string" ||
      typeof arm.currencyCode !== "string" ||
      !isOptional(arm.weight, isNumber) ||
      !isOptional(arm.sumSquaredNetContributionCents, isU64) ||
      !isOptional(arm.convertingExposures, isU64)
    ) {
      fail(INVALID_INPUT);
    }
    for (const key of [
      "exposures",
      "orders",
      "grossRevenueCents",
      "refundedCents",
      "discountCostCents",
      "cogsCents",
    ] as const) {
      if (!isU64(arm[key])) fail(INVALID_INPUT);
    }
  }
}

const present = <T>(value: T | null | undefined): value is T =>
  value !== undefined && value !== null;

/** Distinct converting exposures: the conversion numerator. Defaults to `orders` when not supplied. */
const buyers = (arm: NetMarginArm): number =>
  present(arm.convertingExposures) ? arm.convertingExposures : arm.orders;

function validateArm(arm: NetMarginArm): Ledger {
  const amounts = [
    arm.exposures,
    arm.orders,
    arm.grossRevenueCents,
    arm.refundedCents,
    arm.discountCostCents,
    arm.cogsCents,
  ];
  const squaresInput = present(arm.sumSquaredNetContributionCents)
    ? arm.sumSquaredNetContributionCents
    : undefined;
  if (
    [
      ...amounts,
      ...(squaresInput === undefined ? [] : [squaresInput]),
      ...(present(arm.convertingExposures) ? [arm.convertingExposures] : []),
    ].some((v) => !Number.isSafeInteger(v))
  ) {
    fail("Net margin counts and amounts must be safe integers");
  }
  if (!/^[A-Z]{3}$/.test(arm.currencyCode)) fail("currencyCode must be an ISO 4217 code");
  if (
    arm.variantKey.trim() === "" ||
    buyers(arm) > arm.exposures ||
    buyers(arm) > arm.orders ||
    (buyers(arm) === 0) !== (arm.orders === 0) ||
    (arm.orders === 0 && amounts.slice(2).some((v) => v !== 0))
  ) {
    fail("Invalid net margin arm");
  }
  const weight = present(arm.weight) ? arm.weight : undefined;
  if (weight !== undefined && (!Number.isFinite(weight) || weight <= 0 || weight > 100)) {
    fail("Arm weights must be positive and at most 100");
  }
  const settled = BigInt(arm.grossRevenueCents) - BigInt(arm.refundedCents);
  const net = safe(settled - BigInt(arm.discountCostCents) - BigInt(arm.cogsCents));
  if (squaresInput !== undefined) {
    const squares = BigInt(squaresInput);
    // Cauchy-Schwarz over the converting exposures (the rest add zero), each squaring one buyer's summed net
    // contribution: buyers * sum(x^2) >= (sum x)^2. Anything less implies a negative sample variance.
    const converting = BigInt(buyers(arm));
    if (squares * converting < net * net || (converting === 0n && squares !== 0n)) {
      fail("Invalid squared net contribution");
    }
  }
  return { settled, net };
}

const perExposure = (arm: NetMarginArm, amount: number | bigint) =>
  Number(amount) / Math.max(arm.exposures, 1);

function metrics(arm: NetMarginArm, ledger: Ledger): NetMarginArmMetrics {
  const marginBps =
    ledger.settled > 0n
      ? Number(safe(divRoundHalfAwayFromZero(ledger.net * 10_000n, ledger.settled)))
      : null;
  return {
    variantKey: arm.variantKey,
    exposures: arm.exposures,
    orders: arm.orders,
    convertingExposures: buyers(arm),
    conversionRate: perExposure(arm, buyers(arm)),
    settledRevenueCents: Number(ledger.settled),
    netContributionCents: Number(ledger.net),
    grossRpsCents: perExposure(arm, arm.grossRevenueCents),
    netProfitPerExposureCents: perExposure(arm, ledger.net),
    marginBps,
  };
}

function varianceOfMean(
  arm: NetMarginArm,
  ledger: Ledger,
): readonly [number, "supplied" | "order_fallback"] | null {
  if (arm.exposures < 2) return null;
  const n = BigInt(arm.exposures);
  const nf = arm.exposures;
  let squares: bigint;
  let source: "supplied" | "order_fallback";
  if (present(arm.sumSquaredNetContributionCents)) {
    squares = BigInt(arm.sumSquaredNetContributionCents) * n;
    source = "supplied";
  } else if (buyers(arm) === 0) {
    squares = 0n;
    source = "order_fallback";
  } else {
    // Conservative fallback: every cent that moved, spread evenly over buyers with a coefficient of variation of one.
    const moved = Number(
      BigInt(arm.grossRevenueCents) +
        BigInt(arm.refundedCents) +
        BigInt(arm.discountCostCents) +
        BigInt(arm.cogsCents),
    );
    const scaled = ((2 * moved * moved) / buyers(arm)) * nf;
    const net = Number(ledger.net);
    const centered = Math.max(scaled - net * net, 0) / nf;
    return [centered / (nf * (nf - 1)), "order_fallback"];
  }
  const centered = Number(squares - ledger.net * ledger.net) / nf;
  return [centered / (nf * (nf - 1)), source];
}

/** Complementary error function from arithmetic, `exp` and `sqrt` only (see the kernel's `erfc`). */
export function erfc(x: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (x < 0) return 2 - erfc(-x);
  if (x < 1) {
    const x2 = x * x;
    let term = x;
    let sum = x;
    let k = 0;
    while (k < 60) {
      k += 1;
      term *= -x2 / k;
      const next = term / (2 * k + 1);
      sum += next;
      if (Math.abs(next) < 1e-17 * Math.abs(sum)) break;
    }
    return 1 - (2 / SQRT_PI) * sum;
  }
  if (x > 27) return 0;
  const tiny = 1e-300;
  let f = x;
  let c = x;
  let d = 0;
  let k = 0;
  while (k < 500) {
    k += 1;
    const a = k / 2;
    d = x + a * d;
    if (Math.abs(d) < tiny) d = tiny;
    c = x + a / c;
    if (Math.abs(c) < tiny) c = tiny;
    d = 1 / d;
    const delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return Math.exp(-x * x) / SQRT_PI / f;
}

/** Chi-square survival Q(df/2, x/2) (see the kernel's `chi_square_tail`). */
export function chiSquareTail(x: number, df: number): number {
  if (Number.isNaN(x)) return Number.NaN;
  if (x === Number.POSITIVE_INFINITY) return 0;
  if (x <= 0) return 1;
  const t = x / 2;
  const decay = Math.exp(-t);
  const even = df % 2 === 0;
  let a = even ? 1 : 0.5;
  let term = even ? decay * t : (decay * Math.sqrt(t) * 2) / SQRT_PI;
  let tail = even ? decay : erfc(Math.sqrt(t));
  let k = even ? 2 : 1;
  while (k < df) {
    tail += term;
    a += 1;
    term *= t / a;
    k += 2;
  }
  return Math.min(tail, 1);
}

function reasons(
  guardrails: NetMarginGuardrails,
  control: NetMarginArm,
  treatment: NetMarginArm,
  srm: boolean,
  valueDestroying: boolean,
  probability: number | null,
): NetMarginGuardrailReason[] {
  const out: NetMarginGuardrailReason[] = [];
  const minExposures = guardrails.minExposuresPerArm ?? 0;
  const minConversions = guardrails.minConversionsPerArm ?? 0;
  if (srm) out.push("srm_detected");
  if (valueDestroying) out.push("value_destroying");
  if (control.exposures === 0 || treatment.exposures === 0) out.push("missing_exposures");
  if (control.exposures < minExposures) out.push("insufficient_control_exposures");
  if (treatment.exposures < minExposures) out.push("insufficient_treatment_exposures");
  if (buyers(control) < minConversions) out.push("insufficient_control_conversions");
  if (buyers(treatment) < minConversions) out.push("insufficient_treatment_conversions");
  const minimum = guardrails.minWinProbability;
  if (present(minimum) && (probability === null || probability < minimum)) {
    out.push("below_min_win_probability");
  }
  return out;
}

function compare(
  treatment: NetMarginArm,
  t: Ledger,
  control: NetMarginArm,
  c: Ledger,
  guardrails: NetMarginGuardrails,
  srm: boolean,
): NetMarginTreatmentMetrics {
  const base = metrics(treatment, t);
  const nt = BigInt(treatment.exposures);
  const nc = BigInt(control.exposures);
  const both = nt > 0n && nc > 0n;
  // Signs come from exact cross-multiplication, never from rounded per-exposure floats.
  const grossUp =
    both && BigInt(treatment.grossRevenueCents) * nc > BigInt(control.grossRevenueCents) * nt;
  const ordersUp = both && BigInt(buyers(treatment)) * nc > BigInt(buyers(control)) * nt;
  const netDown = both && t.net * nc < c.net * nt;
  const valueDestroying = (grossUp || ordersUp) && netDown;

  const grossT = perExposure(treatment, treatment.grossRevenueCents);
  const grossC = perExposure(control, control.grossRevenueCents);
  const netT = perExposure(treatment, t.net);
  const netC = perExposure(control, c.net);
  const grossLift = grossT - grossC;
  const netLift = netT - netC;
  // Round the exact rational t.net - nt * c.net / nc once, so a half-cent lift rounds away from zero.
  const projected = both
    ? Number(safe(divRoundHalfAwayFromZero(t.net * nc - nt * c.net, nc)))
    : null;

  const vt = varianceOfMean(treatment, t);
  const vc = varianceOfMean(control, c);
  const variances = vt && vc ? ([vt, vc] as const) : null;
  let probability: number | null = null;
  if (both && variances) {
    const se = Math.sqrt(variances[0][0] + variances[1][0]);
    probability =
      se > 0 ? 0.5 * erfc(-(netLift / se) / Math.SQRT2) : netLift > 0 ? 1 : netLift < 0 ? 0 : 0.5;
  }
  const varianceSource = variances
    ? variances[0][1] === "supplied" && variances[1][1] === "supplied"
      ? "supplied"
      : "order_fallback"
    : null;

  const guardrailReasons = reasons(
    guardrails,
    control,
    treatment,
    srm,
    valueDestroying,
    probability,
  );
  return {
    ...base,
    grossRpsLiftCents: both ? grossLift : null,
    grossLiftPct: both && grossC > 0 ? (grossLift / grossC) * 100 : null,
    conversionLiftAbs: both
      ? perExposure(treatment, buyers(treatment)) - perExposure(control, buyers(control))
      : null,
    netProfitLiftCentsPerExposure: both ? netLift : null,
    netProfitLiftPct: both && netC !== 0 ? (netLift / Math.abs(netC)) * 100 : null,
    projectedIncrementalNetProfitCents: projected,
    valueDestroying,
    probNetProfitPositive: probability,
    varianceSource,
    guardrailsPassed: guardrailReasons.length === 0,
    guardrailReasons,
  };
}

/** Pure TS reference for `computeNetMarginLiftWasm`. Throws the kernel's error message on invalid input. */
export function computeNetMarginLift(input: NetMarginInput): NetMarginLiftResult {
  checkShape(input);
  const guardrails = input.guardrails ?? {};
  const { control, treatments } = input;
  for (const count of [guardrails.minExposuresPerArm, guardrails.minConversionsPerArm]) {
    if (count !== undefined && !Number.isSafeInteger(count)) {
      fail("Net margin counts and amounts must be safe integers");
    }
  }
  const minWin = guardrails.minWinProbability;
  if (present(minWin) && !(minWin >= 0 && minWin <= 1)) {
    fail("minWinProbability must be in [0, 1]");
  }
  const alpha = present(input.srmAlpha) ? input.srmAlpha : 0.001;
  if (!(alpha > 0 && alpha < 1)) fail("srmAlpha must be between 0 and 1 (exclusive)");
  if (treatments.length === 0) fail("At least one treatment is required");
  const arms = [control, ...treatments];
  const ledgers: Ledger[] = [];
  const keys = new Set<string>();
  const controlWeighted = present(control.weight);
  let total = 0;
  let weights = 0;
  for (const arm of arms) {
    ledgers.push(validateArm(arm));
    if (keys.has(arm.variantKey)) fail("Duplicate arm variantKey");
    keys.add(arm.variantKey);
    if (arm.currencyCode !== control.currencyCode) fail("currency_mismatch");
    if (present(arm.weight) !== controlWeighted) {
      fail("Provide positive weights for all arms or omit all weights");
    }
    weights += present(arm.weight) ? arm.weight : 1;
    total += arm.exposures;
  }
  if (controlWeighted && Math.abs(weights - 100) > 1e-9) fail("Arm weights must sum to 100");
  let srmPValue: number | null = null;
  if (total > 0) {
    let chiSquare = -0;
    for (const arm of arms) {
      const expected = (total * (present(arm.weight) ? arm.weight : 1)) / weights;
      // Mirrors the gross lift kernel: a tiny weight can underflow the expected count to zero.
      if (expected <= 0) {
        chiSquare += arm.exposures === 0 ? 0 : Number.POSITIVE_INFINITY;
        continue;
      }
      const diff = arm.exposures - expected;
      chiSquare += (diff * diff) / expected;
    }
    srmPValue = chiSquareTail(chiSquare, treatments.length);
  }
  const srmDetected = srmPValue !== null && srmPValue < alpha;
  const controlLedger = ledgers[0]!;
  const compared = treatments.map((arm, i) =>
    compare(arm, ledgers[i + 1]!, control, controlLedger, guardrails, srmDetected),
  );
  return {
    currencyCode: control.currencyCode,
    control: metrics(control, controlLedger),
    treatments: compared,
    srmDetected,
    srmPValue,
  };
}
