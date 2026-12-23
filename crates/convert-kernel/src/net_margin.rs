//! Net incremental profit and margin lift.
//!
//! Gross AOV/RPS lift rewards a promo that buys revenue at a loss. This module scores each arm on what the merchant
//! keeps: settled revenue (gross minus refunds) minus discount cost and item/GWP cost of goods, all in exact integer
//! minor units of one currency. A treatment whose gross revenue or conversion rises while its net contribution per
//! exposure falls is flagged `valueDestroying` and fails its guardrails.
//!
//! `packages/rules-engine/src/net-margin.ts` mirrors every step operation for operation, so the TS reference and this
//! kernel agree on every integer, boolean and reason, and on floats to the last few ulps.

use crate::blank;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

/// Largest integer JavaScript represents exactly. Inputs and integer outputs stay within it.
const MAX_SAFE: i128 = 9_007_199_254_740_991;
const SQRT_PI: f64 = 1.772_453_850_905_516;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Guardrails {
    min_exposures_per_arm: u64,
    min_conversions_per_arm: u64,
    min_win_probability: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetMarginInput {
    #[serde(default)]
    guardrails: Guardrails,
    srm_alpha: Option<f64>,
    control: NetMarginArm,
    treatments: Vec<NetMarginArm>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NetMarginArm {
    variant_key: String,
    currency_code: String,
    weight: Option<f64>,
    exposures: u64,
    orders: u64,
    gross_revenue_cents: u64,
    refunded_cents: u64,
    discount_cost_cents: u64,
    cogs_cents: u64,
    /// Distinct exposed subjects with at least one settled order. `orders` counts transactions, so a repeat buyer
    /// makes `orders` exceed this and may make it exceed `exposures`. Omitted, it defaults to `orders` and the arm
    /// must keep `orders <= exposures` (the pre-repeat-buyer contract).
    converting_exposures: Option<u64>,
    /// Sum over exposures of each exposure's squared net contribution (non-converting exposures add zero).
    sum_squared_net_contribution_cents: Option<u64>,
}

/// Exact per-arm aggregates in signed minor units.
struct Ledger {
    settled: i128,
    net: i128,
}

fn safe(value: i128) -> Result<i128, String> {
    if value.abs() > MAX_SAFE {
        Err("Net margin amounts exceed safe integer range".into())
    } else {
        Ok(value)
    }
}

/// Integer division rounded half away from zero; `den` is positive.
fn div_round(num: i128, den: i128) -> i128 {
    let quotient = num / den;
    let remainder = num % den;
    if 2 * remainder.abs() >= den {
        quotient + num.signum()
    } else {
        quotient
    }
}

fn valid_currency(code: &str) -> bool {
    code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase())
}

impl NetMarginArm {
    fn validate(&self) -> Result<Ledger, String> {
        let amounts = [
            self.exposures,
            self.orders,
            self.gross_revenue_cents,
            self.refunded_cents,
            self.discount_cost_cents,
            self.cogs_cents,
        ];
        if amounts
            .iter()
            .chain(self.sum_squared_net_contribution_cents.iter())
            .chain(self.converting_exposures.iter())
            .any(|&v| i128::from(v) > MAX_SAFE)
        {
            return Err("Net margin counts and amounts must be safe integers".into());
        }
        if !valid_currency(&self.currency_code) {
            return Err("currencyCode must be an ISO 4217 code".into());
        }
        if blank(&self.variant_key)
            || self.buyers() > self.exposures
            || self.buyers() > self.orders
            || (self.buyers() == 0) != (self.orders == 0)
            || (self.orders == 0 && amounts[2..].iter().any(|&v| v != 0))
        {
            return Err("Invalid net margin arm".into());
        }
        if self
            .weight
            .is_some_and(|w| !w.is_finite() || w <= 0. || w > 100.)
        {
            return Err("Arm weights must be positive and at most 100".into());
        }
        let settled = i128::from(self.gross_revenue_cents) - i128::from(self.refunded_cents);
        let net =
            safe(settled - i128::from(self.discount_cost_cents) - i128::from(self.cogs_cents))?;
        if let Some(squares) = self.sum_squared_net_contribution_cents {
            // Cauchy-Schwarz over the converting exposures (the rest add zero), each squaring one buyer's summed net
            // contribution: buyers * sum(x^2) >= (sum x)^2. Anything less implies a negative sample variance, which
            // would otherwise clamp to zero and report certainty. No buyers means no contribution.
            let squares = i128::from(squares);
            let buyers = i128::from(self.buyers());
            if squares * buyers < net * net || (buyers == 0 && squares != 0) {
                return Err("Invalid squared net contribution".into());
            }
        }
        Ok(Ledger { settled, net })
    }

    /// Distinct converting exposures: the conversion numerator. Defaults to `orders` when not supplied.
    fn buyers(&self) -> u64 {
        self.converting_exposures.unwrap_or(self.orders)
    }

    fn per_exposure(&self, amount: i128) -> f64 {
        amount as f64 / self.exposures.max(1) as f64
    }

    fn metrics(&self, ledger: &Ledger) -> Result<Value, String> {
        let margin_bps = if ledger.settled > 0 {
            Some(safe(div_round(ledger.net * 10_000, ledger.settled))?)
        } else {
            None
        };
        Ok(json!({
            "variantKey": self.variant_key,
            "exposures": self.exposures,
            "orders": self.orders,
            "convertingExposures": self.buyers(),
            "conversionRate": self.per_exposure(i128::from(self.buyers())),
            "settledRevenueCents": ledger.settled as i64,
            "netContributionCents": ledger.net as i64,
            "grossRpsCents": self.per_exposure(i128::from(self.gross_revenue_cents)),
            "netProfitPerExposureCents": self.per_exposure(ledger.net),
            "marginBps": margin_bps.map(|v| v as i64),
        }))
    }

    /// Variance of the mean net contribution per exposure, with where its second moment came from.
    fn variance_of_mean(&self, ledger: &Ledger) -> Option<(f64, &'static str)> {
        if self.exposures < 2 {
            return None;
        }
        let n = i128::from(self.exposures);
        let (squares, source) = match self.sum_squared_net_contribution_cents {
            Some(s) => (i128::from(s) * n, "supplied"),
            None => {
                if self.buyers() == 0 {
                    (0, "order_fallback")
                } else {
                    // Conservative fallback: spread every cent that moved (revenue, refunds, discounts, COGS)
                    // evenly over buyers with a coefficient of variation of one, so E[x^2] = 2 * mean^2.
                    let moved = i128::from(self.gross_revenue_cents)
                        + i128::from(self.refunded_cents)
                        + i128::from(self.discount_cost_cents)
                        + i128::from(self.cogs_cents);
                    let buyers = i128::from(self.buyers());
                    // n * 2 * moved^2 / buyers, kept in floats past i128 range.
                    let scaled = 2. * (moved as f64) * (moved as f64) / buyers as f64 * n as f64;
                    let net_squared = (ledger.net as f64) * (ledger.net as f64);
                    let nf = self.exposures as f64;
                    let centered = (scaled - net_squared).max(0.) / nf;
                    return Some((centered / (nf * (nf - 1.)), "order_fallback"));
                }
            }
        };
        let nf = self.exposures as f64;
        let centered = (squares - ledger.net * ledger.net) as f64 / nf;
        Some((centered / (nf * (nf - 1.)), source))
    }
}

/// Complementary error function from arithmetic, `exp` and `sqrt` only, so the TS reference can repeat it exactly:
/// the Maclaurin series of erf below one, the Laplace continued fraction (modified Lentz) above.
pub(crate) fn erfc(x: f64) -> f64 {
    if x.is_nan() {
        return f64::NAN;
    }
    if x < 0. {
        return 2. - erfc(-x);
    }
    if x < 1. {
        let x2 = x * x;
        let mut term = x;
        let mut sum = x;
        let mut k = 0.;
        while k < 60. {
            k += 1.;
            term *= -x2 / k;
            let next = term / (2. * k + 1.);
            sum += next;
            if next.abs() < 1e-17 * sum.abs() {
                break;
            }
        }
        return 1. - 2. / SQRT_PI * sum;
    }
    if x > 27. {
        return 0.;
    }
    // erfc(x) = exp(-x^2)/sqrt(pi) * 1/(x + (1/2)/(x + 1/(x + (3/2)/(x + ...))))
    let tiny = 1e-300;
    let mut f = x;
    let mut c = x;
    let mut d = 0.;
    let mut k = 0.;
    while k < 500. {
        k += 1.;
        let a = k / 2.;
        d = x + a * d;
        if d.abs() < tiny {
            d = tiny;
        }
        c = x + a / c;
        if c.abs() < tiny {
            c = tiny;
        }
        d = 1. / d;
        let delta = c * d;
        f *= delta;
        if (delta - 1.).abs() < 1e-16 {
            break;
        }
    }
    libm::exp(-x * x) / SQRT_PI / f
}

/// Chi-square survival Q(df/2, x/2), stepping Q(a+1,t) = Q(a,t) + exp(-t) t^a / Gamma(a+1) by recurrence.
pub(crate) fn chi_square_tail(x: f64, df: usize) -> f64 {
    if x.is_nan() {
        return f64::NAN;
    }
    if x == f64::INFINITY {
        return 0.;
    }
    if x <= 0. {
        return 1.;
    }
    let t = x / 2.;
    let decay = libm::exp(-t);
    // term holds exp(-t) t^a / Gamma(a+1) for the current a.
    let (mut a, mut term, mut tail, mut k) = if df.is_multiple_of(2) {
        (1., decay * t, decay, 2)
    } else {
        (0.5, decay * t.sqrt() * 2. / SQRT_PI, erfc(t.sqrt()), 1)
    };
    while k < df {
        tail += term;
        a += 1.;
        term *= t / a;
        k += 2;
    }
    tail.min(1.)
}

impl Guardrails {
    fn reasons(
        &self,
        control: &NetMarginArm,
        treatment: &NetMarginArm,
        srm: bool,
        value_destroying: bool,
        probability: Option<f64>,
    ) -> Vec<&'static str> {
        let mut reasons = Vec::new();
        if srm {
            reasons.push("srm_detected");
        }
        if value_destroying {
            reasons.push("value_destroying");
        }
        if control.exposures == 0 || treatment.exposures == 0 {
            reasons.push("missing_exposures");
        }
        if control.exposures < self.min_exposures_per_arm {
            reasons.push("insufficient_control_exposures");
        }
        if treatment.exposures < self.min_exposures_per_arm {
            reasons.push("insufficient_treatment_exposures");
        }
        if control.buyers() < self.min_conversions_per_arm {
            reasons.push("insufficient_control_conversions");
        }
        if treatment.buyers() < self.min_conversions_per_arm {
            reasons.push("insufficient_treatment_conversions");
        }
        if let Some(minimum) = self.min_win_probability
            && probability.is_none_or(|p| p < minimum)
        {
            reasons.push("below_min_win_probability");
        }
        reasons
    }
}

fn compare(
    treatment: &NetMarginArm,
    t: &Ledger,
    control: &NetMarginArm,
    c: &Ledger,
    guardrails: &Guardrails,
    srm: bool,
) -> Result<Value, String> {
    let mut result = treatment.metrics(t)?;
    let (nt, nc) = (
        i128::from(treatment.exposures),
        i128::from(control.exposures),
    );
    let both = nt > 0 && nc > 0;
    // Signs come from exact cross-multiplication, never from rounded per-exposure floats.
    let gross_up = both
        && i128::from(treatment.gross_revenue_cents) * nc
            > i128::from(control.gross_revenue_cents) * nt;
    let orders_up = both && i128::from(treatment.buyers()) * nc > i128::from(control.buyers()) * nt;
    let net_down = both && t.net * nc < c.net * nt;
    let value_destroying = (gross_up || orders_up) && net_down;

    let gross_rps = (
        treatment.per_exposure(i128::from(treatment.gross_revenue_cents)),
        control.per_exposure(i128::from(control.gross_revenue_cents)),
    );
    let net_rate = (treatment.per_exposure(t.net), control.per_exposure(c.net));
    let gross_lift = gross_rps.0 - gross_rps.1;
    let net_lift = net_rate.0 - net_rate.1;
    let projected = if both {
        // Round the exact rational t.net - nt * c.net / nc once, so a half-cent lift rounds away from zero.
        Some(safe(div_round(t.net * nc - nt * c.net, nc))? as i64)
    } else {
        None
    };

    let variances = treatment
        .variance_of_mean(t)
        .zip(control.variance_of_mean(c));
    let probability = if both {
        variances.map(|((a, _), (b, _))| {
            let se = (a + b).sqrt();
            if se > 0. {
                0.5 * erfc(-(net_lift / se) / std::f64::consts::SQRT_2)
            } else if net_lift > 0. {
                1.
            } else if net_lift < 0. {
                0.
            } else {
                0.5
            }
        })
    } else {
        None
    };
    let variance_source = variances.map(|((_, a), (_, b))| {
        if a == "supplied" && b == "supplied" {
            "supplied"
        } else {
            "order_fallback"
        }
    });

    let reasons = guardrails.reasons(control, treatment, srm, value_destroying, probability);
    result["grossRpsLiftCents"] = json!(both.then_some(gross_lift));
    result["grossLiftPct"] =
        json!((both && gross_rps.1 > 0.).then(|| gross_lift / gross_rps.1 * 100.));
    result["conversionLiftAbs"] = json!(both.then(|| {
        treatment.per_exposure(i128::from(treatment.buyers()))
            - control.per_exposure(i128::from(control.buyers()))
    }));
    result["netProfitLiftCentsPerExposure"] = json!(both.then_some(net_lift));
    result["netProfitLiftPct"] =
        json!((both && net_rate.1 != 0.).then(|| net_lift / net_rate.1.abs() * 100.));
    result["projectedIncrementalNetProfitCents"] = json!(projected);
    result["valueDestroying"] = json!(value_destroying);
    result["probNetProfitPositive"] = json!(probability);
    result["varianceSource"] = json!(variance_source);
    result["guardrailsPassed"] = json!(reasons.is_empty());
    result["guardrailReasons"] = json!(reasons);
    Ok(result)
}

pub fn compute_net_margin_lift<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    let NetMarginInput {
        guardrails,
        srm_alpha,
        control,
        treatments,
    } = NetMarginInput::deserialize(input)
        .map_err(|e| crate::input_error(e, "Invalid net margin input"))?;
    if [
        guardrails.min_exposures_per_arm,
        guardrails.min_conversions_per_arm,
    ]
    .iter()
    .any(|&v| i128::from(v) > MAX_SAFE)
    {
        return Err("Net margin counts and amounts must be safe integers".into());
    }
    if guardrails
        .min_win_probability
        .is_some_and(|p| !(0.0..=1.0).contains(&p))
    {
        return Err("minWinProbability must be in [0, 1]".into());
    }
    let alpha = srm_alpha.unwrap_or(0.001);
    if !(alpha > 0. && alpha < 1.) {
        return Err("srmAlpha must be between 0 and 1 (exclusive)".into());
    }
    if treatments.is_empty() {
        return Err("At least one treatment is required".into());
    }
    let arms: Vec<&NetMarginArm> = std::iter::once(&control).chain(treatments.iter()).collect();
    let mut ledgers = Vec::with_capacity(arms.len());
    let mut keys = HashSet::new();
    let mut total = 0.;
    let mut weights = 0.;
    for arm in &arms {
        ledgers.push(arm.validate()?);
        if !keys.insert(&arm.variant_key) {
            return Err("Duplicate arm variantKey".into());
        }
        if arm.currency_code != control.currency_code {
            return Err("currency_mismatch".into());
        }
        if arm.weight.is_some() != control.weight.is_some() {
            return Err("Provide positive weights for all arms or omit all weights".into());
        }
        weights += arm.weight.unwrap_or(1.);
        total += arm.exposures as f64;
    }
    if control.weight.is_some() && (weights - 100.).abs() > 1e-9 {
        return Err("Arm weights must sum to 100".into());
    }
    // The same expected-split chi-square test as the gross lift kernel.
    let srm_p = (total > 0.).then(|| {
        let chi_square = arms
            .iter()
            .map(|arm| {
                let expected = total * arm.weight.unwrap_or(1.) / weights;
                // Mirrors the gross lift kernel: a tiny weight can underflow the expected count to zero.
                if expected <= 0. {
                    return if arm.exposures == 0 {
                        0.
                    } else {
                        f64::INFINITY
                    };
                }
                (arm.exposures as f64 - expected).powi(2) / expected
            })
            .sum();
        chi_square_tail(chi_square, treatments.len())
    });
    let srm = srm_p.is_some_and(|p| p < alpha);
    let control_ledger = &ledgers[0];
    let mut compared = Vec::with_capacity(treatments.len());
    for (arm, ledger) in treatments.iter().zip(&ledgers[1..]) {
        compared.push(compare(
            arm,
            ledger,
            &control,
            control_ledger,
            &guardrails,
            srm,
        )?);
    }
    Ok(json!({
        "currencyCode": control.currency_code,
        "control": control.metrics(control_ledger)?,
        "treatments": compared,
        "srmDetected": srm,
        "srmPValue": srm_p
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::experiments::compute_experiment_lift;

    fn arm(
        key: &str,
        n: u64,
        k: u64,
        gross: u64,
        refunded: u64,
        discount: u64,
        cogs: u64,
    ) -> Value {
        json!({"variantKey":key,"currencyCode":"USD","exposures":n,"orders":k,
            "grossRevenueCents":gross,"refundedCents":refunded,"discountCostCents":discount,"cogsCents":cogs})
    }
    fn run(body: Value) -> Result<Value, String> {
        compute_net_margin_lift(body)
    }
    fn close(number: &Value, expected: f64) {
        let got = number.as_f64().unwrap();
        assert!(
            (got - expected).abs() <= 1e-12 * expected.abs().max(1.),
            "got {got}, expected {expected}"
        );
    }

    #[test]
    fn exact_integer_ledger_and_margin() {
        let out = run(json!({
            "control": arm("control", 1000, 100, 1_000_000, 50_000, 0, 400_000),
            "treatments": [arm("promo", 1000, 120, 1_100_000, 60_000, 150_000, 480_000)]
        }))
        .unwrap();
        assert_eq!(out["currencyCode"], "USD");
        let c = &out["control"];
        assert_eq!(c["settledRevenueCents"], 950_000);
        assert_eq!(c["netContributionCents"], 550_000);
        assert_eq!(c["marginBps"], 5789); // 550000*10000/950000 = 5789.47
        close(&c["netProfitPerExposureCents"], 550.);
        close(&c["grossRpsCents"], 1000.);
        let t = &out["treatments"][0];
        assert_eq!(t["settledRevenueCents"], 1_040_000);
        assert_eq!(t["netContributionCents"], 410_000);
        assert_eq!(t["marginBps"], 3942); // 3942.307
        close(&t["grossLiftPct"], 10.);
        close(&t["netProfitLiftCentsPerExposure"], -140.);
        close(&t["netProfitLiftPct"], -140. / 550. * 100.);
        assert_eq!(t["projectedIncrementalNetProfitCents"], -140_000);
        assert_eq!(t["valueDestroying"], true);
        assert_eq!(t["guardrailsPassed"], false);
        assert_eq!(t["guardrailReasons"], json!(["value_destroying"]));
    }

    #[test]
    fn value_destroying_gwp_and_bogo_promos_are_caught() {
        // A gift-with-purchase lifts conversion but its unit COGS eats the margin.
        let gwp = run(json!({
            "control": arm("control", 5000, 250, 2_500_000, 0, 0, 1_250_000),
            "treatments": [arm("gwp", 5000, 300, 2_400_000, 0, 0, 1_500_000)]
        }))
        .unwrap();
        let t = &gwp["treatments"][0];
        assert!(t["grossLiftPct"].as_f64().unwrap() < 0.);
        assert!(t["conversionLiftAbs"].as_f64().unwrap() > 0.);
        assert_eq!(t["valueDestroying"], true);
        // BOGO: gross up 30%, but the free unit's discount and COGS sink net contribution.
        let bogo = run(json!({
            "control": arm("control", 2000, 100, 500_000, 10_000, 0, 200_000),
            "treatments": [arm("bogo", 2000, 110, 650_000, 15_000, 160_000, 330_000)]
        }))
        .unwrap();
        let t = &bogo["treatments"][0];
        close(&t["grossLiftPct"], 30.);
        assert_eq!(t["valueDestroying"], true);
        assert_eq!(t["projectedIncrementalNetProfitCents"], -145_000);
        // A genuinely profitable treatment is not flagged.
        let good = run(json!({
            "control": arm("control", 2000, 100, 500_000, 0, 0, 200_000),
            "treatments": [arm("good", 2000, 110, 560_000, 0, 10_000, 220_000)]
        }))
        .unwrap();
        assert_eq!(good["treatments"][0]["valueDestroying"], false);
        assert_eq!(good["treatments"][0]["guardrailsPassed"], true);
    }

    #[test]
    fn over_refunds_go_negative_cleanly() {
        let out = run(json!({
            "control": arm("control", 10, 2, 1000, 1500, 100, 200),
            "treatments": [arm("t", 10, 2, 1000, 0, 0, 0)]
        }))
        .unwrap();
        assert_eq!(out["control"]["settledRevenueCents"], -500);
        assert_eq!(out["control"]["netContributionCents"], -800);
        assert_eq!(out["control"]["marginBps"], Value::Null);
        close(&out["treatments"][0]["netProfitLiftPct"], 180. / 80. * 100.);
    }

    #[test]
    fn zero_exposures_are_neutral_and_flagged() {
        let out = run(json!({
            "control": arm("control", 0, 0, 0, 0, 0, 0),
            "treatments": [arm("t", 0, 0, 0, 0, 0, 0)]
        }))
        .unwrap();
        assert_eq!(out["srmPValue"], Value::Null);
        assert_eq!(out["srmDetected"], false);
        let t = &out["treatments"][0];
        assert_eq!(t["grossLiftPct"], Value::Null);
        assert_eq!(t["projectedIncrementalNetProfitCents"], Value::Null);
        assert_eq!(t["probNetProfitPositive"], Value::Null);
        assert_eq!(t["valueDestroying"], false);
        assert_eq!(t["guardrailReasons"], json!(["missing_exposures"]));
    }

    #[test]
    fn srm_matches_the_gross_lift_kernel() {
        for (a, b, weights) in [
            (80, 20, None),
            (510, 490, None),
            (205, 800, Some((20., 80.))),
        ] {
            let mut control = arm("control", a, 0, 0, 0, 0, 0);
            let mut treatment = arm("t", b, 0, 0, 0, 0, 0);
            let mut gc = json!({"variantKey":"control","exposures":a,"orders":0,"accepts":0,"revenueCents":0});
            let mut gt =
                json!({"variantKey":"t","exposures":b,"orders":0,"accepts":0,"revenueCents":0});
            if let Some((wc, wt)) = weights {
                control["weight"] = json!(wc);
                treatment["weight"] = json!(wt);
                gc["weight"] = json!(wc);
                gt["weight"] = json!(wt);
            }
            let net = run(json!({"control":control,"treatments":[treatment]})).unwrap();
            let gross = compute_experiment_lift(json!({"control":gc,"treatments":[gt]})).unwrap();
            assert_eq!(net["srmDetected"], gross["srmDetected"]);
            close(&net["srmPValue"], gross["srmPValue"].as_f64().unwrap());
        }
        let three = run(json!({"control":arm("c",100,0,0,0,0,0),"treatments":[arm("a",100,0,0,0,0,0),arm("b",160,0,0,0,0,0)]})).unwrap();
        let g = |k: &str, n: u64| json!({"variantKey":k,"exposures":n,"orders":0,"accepts":0,"revenueCents":0});
        let gross = compute_experiment_lift(
            json!({"control":g("c",100),"treatments":[g("a",100),g("b",160)]}),
        )
        .unwrap();
        close(&three["srmPValue"], gross["srmPValue"].as_f64().unwrap());
        let out =
            run(json!({"control":arm("c",80,0,0,0,0,0),"treatments":[arm("t",20,0,0,0,0,0)]}))
                .unwrap();
        assert_eq!(
            out["treatments"][0]["guardrailReasons"],
            json!(["srm_detected"])
        );
    }

    #[test]
    fn erfc_and_chi_square_match_libm() {
        let mut x = -6.;
        while x <= 27. {
            let expected = libm::erfc(x);
            let got = erfc(x);
            assert!(
                (got - expected).abs() <= 1e-13 * expected.max(1e-300)
                    || (got - expected).abs() < 1e-300,
                "erfc({x}): got {got}, expected {expected}"
            );
            x += 0.0625;
        }
        for df in 1..=9 {
            for x in [0.01, 0.5, 1., 3.84, 10., 37., 120.] {
                let t: f64 = x / 2.;
                // Reference by direct series of the lower incomplete gamma.
                let a = df as f64 / 2.;
                let mut term = 1. / a;
                let mut sum = term;
                for k in 1..2000 {
                    term *= t / (a + k as f64);
                    sum += term;
                }
                let lower = (a * t.ln() - t - libm::lgamma(a)).exp() * sum;
                let expected = 1. - lower;
                if expected < 1e-6 {
                    continue;
                }
                let got = chi_square_tail(x, df);
                assert!(
                    (got - expected).abs() < 1e-10,
                    "df {df} x {x}: got {got}, expected {expected}"
                );
            }
        }
    }

    #[test]
    fn probability_uses_supplied_variance_or_conservative_fallback() {
        let mut control = arm("control", 1000, 100, 100_000, 0, 0, 40_000);
        let mut treatment = arm("t", 1000, 100, 110_000, 0, 0, 40_000);
        let fallback =
            run(json!({"control":control.clone(),"treatments":[treatment.clone()]})).unwrap();
        let t = &fallback["treatments"][0];
        assert_eq!(t["varianceSource"], "order_fallback");
        let p_fallback = t["probNetProfitPositive"].as_f64().unwrap();
        assert!(p_fallback > 0.5 && p_fallback < 1.);
        // Each order nets exactly 600 (control) or 700 (treatment) cents: far less spread than the fallback assumes.
        control["sumSquaredNetContributionCents"] = json!(100u64 * 600 * 600);
        treatment["sumSquaredNetContributionCents"] = json!(100u64 * 700 * 700);
        let supplied = run(
            json!({"control":control.clone(),"treatments":[treatment.clone()],
            "guardrails":{"minWinProbability":0.95}}),
        )
        .unwrap();
        let t = &supplied["treatments"][0];
        assert_eq!(t["varianceSource"], "supplied");
        let p = t["probNetProfitPositive"].as_f64().unwrap();
        assert!(p > p_fallback, "{p} <= {p_fallback}");
        // Exact normal tail: se^2 = sum of per-arm variance of the mean.
        let var = |s: f64, net: f64| (s * 1000. - net * net) / 1000. / (1000. * 999.);
        let se = (var(100. * 700. * 700., 70_000.) + var(100. * 600. * 600., 60_000.)).sqrt();
        close(
            &t["probNetProfitPositive"],
            0.5 * libm::erfc(-(10. / se) / std::f64::consts::SQRT_2),
        );
        let strict = run(json!({"control":control,"treatments":[treatment],
            "guardrails":{"minWinProbability":0.999_999_999}}))
        .unwrap();
        assert_eq!(
            strict["treatments"][0]["guardrailReasons"],
            json!(["below_min_win_probability"])
        );
    }

    #[test]
    fn guardrails_report_sample_quality_in_order() {
        let out = run(json!({
            "control": arm("control", 100, 1, 1000, 0, 0, 0),
            "treatments": [arm("t", 100, 1, 1000, 0, 0, 0)],
            "guardrails": {"minExposuresPerArm": 101, "minConversionsPerArm": 2, "minWinProbability": 0.9}
        }))
        .unwrap();
        assert_eq!(
            out["treatments"][0]["guardrailReasons"],
            json!([
                "insufficient_control_exposures",
                "insufficient_treatment_exposures",
                "insufficient_control_conversions",
                "insufficient_treatment_conversions",
                "below_min_win_probability"
            ])
        );
    }

    #[test]
    fn rejects_invalid_inputs_fail_closed() {
        let ok =
            || json!({"control":arm("c",10,1,100,0,0,0),"treatments":[arm("t",10,1,100,0,0,0)]});
        assert!(run(ok()).is_ok());
        let mut mixed = ok();
        mixed["treatments"][0]["currencyCode"] = json!("EUR");
        assert_eq!(run(mixed).unwrap_err(), "currency_mismatch");
        for (path, value) in [
            ("/control/grossRevenueCents", json!(-1)),
            ("/control/refundedCents", json!(1.5)),
            ("/control/cogsCents", json!("1")),
            ("/control/exposures", Value::Null),
            ("/control/currencyCode", json!("usd")),
            ("/control/currencyCode", json!("USDX")),
            ("/control/variantKey", json!(" ")),
            ("/control/orders", json!(11)),
            (
                "/control/discountCostCents",
                json!(9_007_199_254_740_992u64),
            ),
            ("/srmAlpha", json!(0)),
            ("/guardrails/minWinProbability", json!(1.5)),
        ] {
            let mut input = ok();
            if path == "/srmAlpha" {
                input["srmAlpha"] = value;
            } else if path.starts_with("/guardrails") {
                input["guardrails"] = json!({"minWinProbability": value});
            } else {
                *input.pointer_mut(path).unwrap() = value;
            }
            assert!(run(input).is_err(), "{path} accepted");
        }
        let mut no_orders = ok();
        no_orders["control"] = arm("c", 10, 0, 0, 0, 0, 5);
        assert_eq!(run(no_orders).unwrap_err(), "Invalid net margin arm");
        let mut duplicate = ok();
        duplicate["treatments"][0]["variantKey"] = json!("c");
        assert_eq!(run(duplicate).unwrap_err(), "Duplicate arm variantKey");
        let mut empty = ok();
        empty["treatments"] = json!([]);
        assert!(run(empty).is_err());
        let mut weights = ok();
        weights["control"]["weight"] = json!(50);
        assert!(run(weights.clone()).is_err());
        weights["treatments"][0]["weight"] = json!(40);
        assert_eq!(run(weights).unwrap_err(), "Arm weights must sum to 100");
        let mut squares = ok();
        squares["control"]["sumSquaredNetContributionCents"] = json!(999);
        assert_eq!(
            run(squares).unwrap_err(),
            "Invalid squared net contribution"
        );
        assert_eq!(
            compute_net_margin_lift(&mut serde_json::Deserializer::from_str("{")).unwrap_err(),
            "invalid_json"
        );
    }

    #[test]
    fn overflow_bounds_fail_closed() {
        let max = 9_007_199_254_740_991u64;
        // Net contribution below -(2^53 - 1) cannot be represented exactly by a JS consumer.
        let out = run(json!({
            "control": arm("c", max, 1, 0, max, max, max),
            "treatments": [arm("t", 10, 1, 100, 0, 0, 0)]
        }));
        assert_eq!(
            out.unwrap_err(),
            "Net margin amounts exceed safe integer range"
        );
        // The largest representable ledgers still compute exactly.
        let out = run(json!({
            "control": arm("c", max, max, max, 0, 0, 0),
            "treatments": [arm("t", max, max, max, 0, max, 0)]
        }))
        .unwrap();
        assert_eq!(out["control"]["netContributionCents"], max);
        assert_eq!(out["treatments"][0]["netContributionCents"], 0);
        assert_eq!(
            out["treatments"][0]["projectedIncrementalNetProfitCents"],
            -(max as i64)
        );
        assert_eq!(out["treatments"][0]["marginBps"], 0);
    }

    #[test]
    fn impossible_supplied_variance_fails_closed() {
        // n * sum(x^2) < (sum x)^2: a negative sample variance, which used to clamp to zero and report certainty.
        let mut input = json!({"control":arm("c",1000,100,100_000,0,0,40_000),"treatments":[arm("t",1000,100,110_000,0,0,40_000)]});
        input["control"]["sumSquaredNetContributionCents"] = json!(3_599_999); // 60000^2 / 1000 - 1
        input["treatments"][0]["sumSquaredNetContributionCents"] = json!(100u64 * 700 * 700);
        assert_eq!(
            run(input.clone()).unwrap_err(),
            "Invalid squared net contribution"
        );
        // Exactly n * sum(x^2) == (sum x)^2 still implies every exposure, converting or not, netted the same,
        // which is impossible with 900 non-converting exposures: fail closed instead of probability 1.
        input["control"]["sumSquaredNetContributionCents"] = json!(3_600_000);
        assert_eq!(
            run(input.clone()).unwrap_err(),
            "Invalid squared net contribution"
        );
        // The tightest feasible second moment (every order nets the same) is accepted with positive variance.
        input["control"]["sumSquaredNetContributionCents"] = json!(100u64 * 600 * 600);
        let p = run(input).unwrap()["treatments"][0]["probNetProfitPositive"]
            .as_f64()
            .unwrap();
        assert!(p > 0.5 && p < 1., "{p}");
    }

    #[test]
    fn projected_profit_rounds_the_exact_half_cent_lift() {
        // Exact lift: 1 - 1 * 1 / 2 = 0.5 cents, which rounds to 1; mirrored it rounds to -1.
        let out = run(json!({"control":arm("c",2,1,1,0,0,0),"treatments":[arm("t",1,1,1,0,0,0)]}))
            .unwrap();
        assert_eq!(
            out["treatments"][0]["projectedIncrementalNetProfitCents"],
            1
        );
        let out = run(json!({"control":arm("c",2,2,3,0,0,0),"treatments":[arm("t",1,1,1,0,0,0)]}))
            .unwrap();
        assert_eq!(
            out["treatments"][0]["projectedIncrementalNetProfitCents"],
            -1
        );
        // 3 * 1 / 2 = 1.5 subtracted from 2: 0.5 -> 1, not 2 - round(1.5) = 0.
        let out = run(json!({"control":arm("c",2,1,1,0,0,0),"treatments":[arm("t",3,1,2,0,0,0)]}))
            .unwrap();
        assert_eq!(
            out["treatments"][0]["projectedIncrementalNetProfitCents"],
            1
        );
    }

    #[test]
    fn srm_expected_count_underflow_matches_the_gross_lift_kernel() {
        let tiny = 5e-324;
        for treatment_exposures in [0u64, 1] {
            let mut control = arm("c", 5, 0, 0, 0, 0, 0);
            let mut treatment = arm("t", treatment_exposures, 0, 0, 0, 0, 0);
            control["weight"] = json!(100.);
            treatment["weight"] = json!(tiny);
            let net = run(json!({"control":control,"treatments":[treatment]})).unwrap();
            let g = |k: &str, n: u64, w: f64| json!({"variantKey":k,"exposures":n,"orders":0,"accepts":0,"revenueCents":0,"weight":w});
            let gross = compute_experiment_lift(
                json!({"control":g("c",5,100.),"treatments":[g("t",treatment_exposures,tiny)]}),
            )
            .unwrap();
            assert!(net["srmPValue"].is_f64(), "{}", net["srmPValue"]);
            assert_eq!(net["srmPValue"], gross["srmPValue"]);
            assert_eq!(net["srmDetected"], gross["srmDetected"]);
            assert_eq!(net["srmDetected"], treatment_exposures == 1);
        }
    }

    #[test]
    fn guardrail_counts_must_be_safe_integers() {
        for key in ["minExposuresPerArm", "minConversionsPerArm"] {
            let mut guardrails = json!({});
            guardrails[key] = json!(9_007_199_254_740_992u64);
            let out = run(
                json!({"control":arm("c",10,1,100,0,0,0),"treatments":[arm("t",10,1,100,0,0,0)],
                "guardrails":guardrails}),
            );
            assert_eq!(
                out.unwrap_err(),
                "Net margin counts and amounts must be safe integers"
            );
            guardrails[key] = json!(9_007_199_254_740_991u64);
            let out = run(
                json!({"control":arm("c",10,1,100,0,0,0),"treatments":[arm("t",10,1,100,0,0,0)],
                "guardrails":guardrails}),
            );
            assert!(out.is_ok());
        }
    }

    #[test]
    fn repeat_buyer_with_two_orders_is_one_conversion() {
        // One exposed subject placed two orders: orders exceed exposures, but there is one buyer.
        let mut treatment = arm("t", 1, 2, 20, 0, 0, 0);
        treatment["convertingExposures"] = json!(1);
        treatment["sumSquaredNetContributionCents"] = json!(400);
        let out =
            run(json!({"control":arm("c",1,0,0,0,0,0),"treatments":[treatment.clone()]})).unwrap();
        let t = &out["treatments"][0];
        assert_eq!(t["orders"], 2);
        assert_eq!(t["convertingExposures"], 1);
        close(&t["conversionRate"], 1.);
        assert_eq!(t["netContributionCents"], 20);
        // Without the distinct-buyer count the old contract still refuses orders > exposures.
        treatment
            .as_object_mut()
            .unwrap()
            .remove("convertingExposures");
        assert_eq!(
            run(json!({"control":arm("c",1,0,0,0,0,0),"treatments":[treatment]})).unwrap_err(),
            "Invalid net margin arm"
        );
    }

    #[test]
    fn repeat_purchases_do_not_inflate_conversion_guardrails() {
        // 10 exposures, 2 distinct buyers placing 5 orders each: conversion is 0.2, not 1.0.
        let mut treatment = arm("t", 10, 10, 1000, 0, 0, 0);
        treatment["convertingExposures"] = json!(2);
        let control = arm("c", 10, 2, 1000, 0, 0, 0);
        let out = run(json!({"control":control,"treatments":[treatment],
            "guardrails":{"minConversionsPerArm":3}}))
        .unwrap();
        let t = &out["treatments"][0];
        close(&t["conversionRate"], 0.2);
        close(&t["conversionLiftAbs"], 0.);
        assert_eq!(
            t["guardrailReasons"],
            json!([
                "insufficient_control_conversions",
                "insufficient_treatment_conversions"
            ])
        );
        // Buyers may not exceed exposures or orders, and orders need at least one buyer.
        for (orders, buyers) in [(12u64, 11u64), (2, 3), (2, 0)] {
            let mut bad = arm("t", 10, orders, 1000, 0, 0, 0);
            bad["convertingExposures"] = json!(buyers);
            assert_eq!(
                run(json!({"control":arm("c",10,2,1000,0,0,0),"treatments":[bad]})).unwrap_err(),
                "Invalid net margin arm",
                "orders {orders} buyers {buyers}"
            );
        }
    }

    #[test]
    fn impossible_second_moment_against_buyers_fails_closed() {
        // 2 buyers netting 1000 in total need sum(x^2) >= 1000^2 / 2 = 500000, though 10 orders would allow 100000.
        let mut treatment = arm("t", 10, 10, 1000, 0, 0, 0);
        treatment["convertingExposures"] = json!(2);
        treatment["sumSquaredNetContributionCents"] = json!(499_999);
        let input = |t: &Value| json!({"control":arm("c",10,2,1000,0,0,0),"treatments":[t]});
        assert_eq!(
            run(input(&treatment)).unwrap_err(),
            "Invalid squared net contribution"
        );
        treatment["sumSquaredNetContributionCents"] = json!(500_000);
        assert!(run(input(&treatment)).is_ok());
    }

    #[test]
    fn rounding_is_half_away_from_zero() {
        assert_eq!(div_round(5, 2), 3);
        assert_eq!(div_round(-5, 2), -3);
        assert_eq!(div_round(4, 3), 1);
        assert_eq!(div_round(-4, 3), -1);
        assert_eq!(div_round(0, 7), 0);
    }
}
