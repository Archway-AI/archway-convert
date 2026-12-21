"use client";

import { useId, useState } from "react";

const ERX = 8.45062911510467529297e-1;
const PP = [
  1.28379167095512558561e-1, -3.2504210724700149937e-1, -2.84817495755985104766e-2,
  -5.77027029648944159157e-3, -2.37630166566501626084e-5,
];
const QQ = [
  3.97917223959155352819e-1, 6.50222499887672944485e-2, 5.08130628187576562776e-3,
  1.32494738004321644526e-4, -3.9602282787753681232e-6,
];
const PA = [
  -2.36211856075265944077e-3, 4.14856118683748331666e-1, -3.72207876035701323847e-1,
  3.18346619901161753674e-1, -1.10894694282396677476e-1, 3.54783043256182359371e-2,
  -2.166375594868790843e-3,
];
const QA = [
  1.06420880400844228286e-1, 5.40397917702171048937e-1, 7.18286544141962662868e-2,
  1.26171219808761642112e-1, 1.36370839120290507362e-2, 1.1984499846799107417e-2,
];
const RA = [
  -9.86494403484714822705e-3, -6.93858572707181764372e-1, -1.05586262253232909814e1,
  -6.23753324503260060396e1, -1.62396669462573470355e2, -1.84605092906711035994e2,
  -8.12874355063065934246e1, -9.81432934416914548592,
];
const SA = [
  1.96512716674392571292e1, 1.376577541435190426e2, 4.34565877475229228821e2,
  6.45387271733267880336e2, 4.29008140027567833386e2, 1.08635005541779435134e2,
  6.57024977031928170135, -6.04244152148580987438e-2,
];
const RB = [
  -9.86494292470009928597e-3, -7.99283237680523006574e-1, -1.77579549177547519889e1,
  -1.60636384855821916062e2, -6.37566443368389627722e2, -1.02509513161107724954e3,
  -4.83519191608651397019e2,
];
const SB = [
  3.03380607434824582924e1, 3.25792512996573918826e2, 1.53672958608443695994e3,
  3.19985821950859553908e3, 2.55305040643316442583e3, 4.74528541206955367215e2,
  -2.24409524465858183362e1,
];

const poly = (c: readonly number[], s: number) => c.reduceRight((acc, k) => k + s * acc, 0);
const denom = (c: readonly number[], s: number) => 1 + s * poly(c, s);

const bits = new DataView(new ArrayBuffer(8));
function highWord(x: number) {
  bits.setFloat64(0, x);
  return bits.getUint32(0);
}
function clearLowWord(x: number) {
  bits.setFloat64(0, x);
  bits.setUint32(4, 0);
  return bits.getFloat64(0);
}

function erfcTail(ix: number, x: number) {
  if (ix < 0x3ff40000) {
    const s = Math.abs(x) - 1;
    return 1 - ERX - poly(PA, s) / denom(QA, s);
  }
  const ax = Math.abs(x);
  const s = 1 / (ax * ax);
  const [r, q] = ix < 0x4006db6d ? [poly(RA, s), denom(SA, s)] : [poly(RB, s), denom(SB, s)];
  const z = clearLowWord(ax);
  return (Math.exp(-z * z - 0.5625) * Math.exp((z - ax) * (z + ax) + r / q)) / ax;
}

export function erfc(x: number): number {
  const word = highWord(x);
  const negative = word >>> 31 === 1;
  const ix = word & 0x7fffffff;
  if (ix >= 0x7ff00000) return (negative ? 2 : 0) + 1 / x;
  if (ix < 0x3feb0000) {
    if (ix < 0x3c700000) return 1 - x;
    const z = x * x;
    const y = poly(PP, z) / denom(QQ, z);
    if (negative || ix < 0x3fd00000) return 1 - (x + x * y);
    return 0.5 - (x - 0.5 + x * y);
  }
  if (ix < 0x403c0000) return negative ? 2 - erfcTail(ix, x) : erfcTail(ix, x);
  return negative ? 2 : 0;
}

function normalCritical(tail: number) {
  let [low, high] = [-40, 40];
  for (let i = 0; i < 64; i++) {
    const mid = (low + high) / 2;
    if (erfc(mid / Math.SQRT2) > 2 * tail) low = mid;
    else high = mid;
  }
  return high;
}

export interface SampleSizeInput {
  readonly baselineRate: number;
  readonly mdeRelative: number;
  readonly alpha: number;
  readonly power: number;
  readonly dailyTraffic: number;
}

export type SampleSizeResult =
  | {
      readonly ok: true;
      readonly controlExposures: number;
      readonly treatmentExposures: number;
      readonly totalExposures: number;
      readonly estimatedDays: number;
    }
  | { readonly ok: false; readonly message: string };

const fail = (message: string) => ({ ok: false, message }) as const;
const parse = (value: string) => (value.trim() === "" ? Number.NaN : Number(value));

export function computeSampleSize({
  baselineRate: p,
  mdeRelative,
  alpha,
  power,
  dailyTraffic,
}: SampleSizeInput): SampleSizeResult {
  if (![p, mdeRelative, alpha, power, dailyTraffic].every(Number.isFinite))
    return fail("Enter a number in every field.");
  if (!(p > 0 && p < 1)) return fail("Enter a baseline conversion rate between 0% and 100%.");
  if (!(mdeRelative > 0)) return fail("Enter a relative lift above 0%.");
  const delta = p * mdeRelative;
  const q = p + delta;
  if (!(q < 1)) return fail("Baseline plus lift must stay below a 100% conversion rate.");
  if (!(alpha > 0 && alpha < power && power > 0.5 && power < 1))
    return fail("Choose a significance level below the statistical power.");
  if (!(Number.isInteger(dailyTraffic) && dailyTraffic >= 1))
    return fail("Enter daily visitors as a whole number of at least 1.");

  const pooled = p + delta / 2;
  const nullSd = Math.sqrt(pooled * (1 - pooled) * 2);
  const altSd = Math.sqrt(p * (1 - p) + q * (1 - q));
  const numerator = normalCritical(alpha / 2) * nullSd - normalCritical(power) * altSd;
  if (!Number.isFinite(numerator) || numerator <= 0)
    return fail("These inputs do not produce a valid sample size.");
  const ratio = numerator / delta;
  const perArm = Math.ceil(ratio * ratio);
  const total = perArm * 2;
  if (!Number.isSafeInteger(total))
    return fail("The lift is too small to detect. Increase the baseline or the lift.");
  const whole = Math.floor(total / dailyTraffic);
  return {
    ok: true,
    controlExposures: perArm,
    treatmentExposures: perArm,
    totalExposures: total,
    estimatedDays: whole * dailyTraffic < total ? whole + 1 : whole,
  };
}

const count = new Intl.NumberFormat("en-US");

const percent = (rate: number, digits: number) =>
  new Intl.NumberFormat("en-US", {
    style: "percent",
    minimumFractionDigits: 1,
    maximumFractionDigits: digits,
  }).format(rate);

/** Shows what a relative lift means, with extra decimals only when both rates would read the same. */
export function workedExample(baselineRate: number, mdeRelative: number) {
  const target = baselineRate + baselineRate * mdeRelative;
  let digits = 2;
  while (digits < 12 && percent(baselineRate, digits) === percent(target, digits)) digits++;
  return `Tests a move from ${percent(baselineRate, digits)} to ${percent(target, digits)} conversion.`;
}

export function SampleSizeCalculator() {
  const id = useId();
  const [baseline, setBaseline] = useState("4.0");
  const [lift, setLift] = useState("15");
  const [power, setPower] = useState("0.8");
  const [alpha, setAlpha] = useState("0.05");
  const [traffic, setTraffic] = useState("2000");
  const baselineRate = parse(baseline) / 100;
  const mdeRelative = parse(lift) / 100;
  const result = computeSampleSize({
    baselineRate,
    mdeRelative,
    alpha: Number(alpha),
    power: Number(power),
    dailyTraffic: parse(traffic),
  });
  const fields = [
    ["baseline", "Baseline conversion rate (%)", baseline, setBaseline, "0.1"],
    ["lift", "Smallest relative lift to detect (%)", lift, setLift, "1"],
    ["traffic", "Daily visitors", traffic, setTraffic, "1"],
  ] as const;
  return (
    <>
      <h2>Sample size calculator</h2>
      <p className="muted">Estimate how many visitors and days a 50/50 split test needs.</p>
      <div className="row">
        {fields.map(([key, label, value, set, step]) => (
          <label key={key} htmlFor={id + key}>
            {label}
            <input
              id={id + key}
              type="number"
              inputMode="decimal"
              min="0"
              step={step}
              value={value}
              onChange={(event) => set(event.target.value)}
            />
          </label>
        ))}
        <label htmlFor={id + "power"}>
          Statistical power
          <select id={id + "power"} value={power} onChange={(e) => setPower(e.target.value)}>
            <option value="0.8">80%</option>
            <option value="0.9">90%</option>
          </select>
        </label>
        <label htmlFor={id + "alpha"}>
          Significance level
          <select id={id + "alpha"} value={alpha} onChange={(e) => setAlpha(e.target.value)}>
            <option value="0.05">5% (95% confidence)</option>
            <option value="0.01">1% (99% confidence)</option>
          </select>
        </label>
      </div>
      <div aria-live="polite">
        {result.ok ? (
          <>
            <p>{workedExample(baselineRate, mdeRelative)}</p>
            <dl className="columns">
              {(
                [
                  ["Control group", result.controlExposures, "visitors"],
                  ["Test group", result.treatmentExposures, "visitors"],
                  ["Total needed", result.totalExposures, "visitors"],
                  [
                    "Estimated run",
                    result.estimatedDays,
                    result.estimatedDays === 1 ? "day" : "days",
                  ],
                ] as const
              ).map(([label, value, unit]) => (
                <div key={label}>
                  <dt className="muted">{label}</dt>
                  <dd style={{ margin: "4px 0 0" }}>
                    <strong>{count.format(value)}</strong> {unit}
                  </dd>
                </div>
              ))}
            </dl>
          </>
        ) : (
          <p className="warning">{result.message}</p>
        )}
      </div>
    </>
  );
}
