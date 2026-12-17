use crate::blank;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(transparent)]
struct Secret(String);

impl Drop for Secret {
    fn drop(&mut self) {
        // SAFETY: zero is valid UTF-8, and each byte is exclusively owned.
        for byte in unsafe { self.0.as_bytes_mut() } {
            unsafe { std::ptr::write_volatile(byte, 0) };
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssignmentInput {
    tenant_secret: Secret,
    tenant_id: String,
    subject_token: String,
    experiment: Experiment,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Experiment {
    experiment_id: String,
    status: String,
    variants: Vec<Variant>,
    winner_variant_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Variant {
    variant_key: String,
    weight: f64,
    is_holdout: bool,
    block_key: Option<String>,
}

impl Experiment {
    fn validate(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        let mut keys = HashSet::new();
        let mut total = 0u64;
        for (i, v) in self.variants.iter().enumerate() {
            if blank(&v.variant_key) {
                errors.push(format!("variants[{i}].variantKey must be non-empty"));
            } else if !keys.insert(&v.variant_key) {
                errors.push(format!("duplicate variantKey \"{}\"", v.variant_key));
            }
            if v.weight.fract() != 0. || !(0.0..=100.0).contains(&v.weight) {
                errors.push(format!(
                    "variants[{i}].weight must be an integer between 0 and 100"
                ));
            } else {
                total += v.weight as u64;
            }
        }
        if self.variants.is_empty() {
            errors.push("experiment must define at least one variant".into());
        } else if total != 100 {
            errors.push(format!("variant weights must sum to 100 (got {total})"));
        }
        if !errors.is_empty() {
            return Err(format!(
                "Invalid experiment variants ({}): {}",
                self.experiment_id,
                errors.join("; ")
            ));
        }
        Ok(())
    }
}

pub fn assign_bucket<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    let req = AssignmentInput::deserialize(input)
        .map_err(|e| crate::input_error(e, "Invalid bucket input"))?;
    let exp = &req.experiment;
    exp.validate()?;
    let skip = |reason: &str| {
        Ok(json!({
            "assigned": false,
            "experimentId": exp.experiment_id,
            "status": exp.status,
            "reason": reason
        }))
    };
    let winner = match exp.status.as_str() {
        "running" => None,
        "concluded" => match exp
            .variants
            .iter()
            .find(|v| Some(&v.variant_key) == exp.winner_variant_key.as_ref())
        {
            Some(v) => Some(v),
            None => return skip("winner_not_found"),
        },
        _ => return skip("experiment_not_running"),
    };

    for (field, label) in [
        (&req.tenant_secret.0, "tenantSecret"),
        (&req.tenant_id, "tenantId"),
        (&exp.experiment_id, "experimentId"),
        (&req.subject_token, "subjectToken"),
    ] {
        if blank(field) {
            return Err(format!("{label} must be a non-empty string"));
        }
        if field.contains('\0') {
            return Err(format!("{label} must not contain null bytes"));
        }
    }
    let mac = Hmac::<Sha256>::new_from_slice(req.tenant_secret.0.as_bytes())
        .expect("HMAC accepts any key length");
    let digest = |domain: &[u8]| {
        let mut h = mac.clone();
        h.update(domain);
        for part in [&req.tenant_id, &exp.experiment_id, &req.subject_token] {
            h.update(&[0]);
            h.update(part.as_bytes());
        }
        h.finalize().into_bytes()
    };
    let (bucket, v) = if let Some(v) = winner {
        (0, v)
    } else {
        let bucket = u64::from_be_bytes(digest(b"bucket")[..8].try_into().unwrap()) % 100;
        let mut cursor = 0;
        let v = exp
            .variants
            .iter()
            .find(|v| {
                cursor += v.weight as u64;
                bucket < cursor
            })
            .expect("validated weights cover every bucket");
        (bucket, v)
    };
    let mut result = json!({
        "assigned": true,
        "experimentId": exp.experiment_id,
        "variantKey": v.variant_key,
        "isHoldout": v.is_holdout,
        "bucket": bucket,
        "exposureHash": format!("{:x}", digest(b"exposure"))
    });
    if let Some(block) = &v.block_key {
        result["blockKey"] = json!(block);
    }
    Ok(result)
}

#[cfg(test)]
mod bucket_tests {
    use super::*;

    fn sample() -> Value {
        json!({"tenantSecret":"fixture","tenantId":"t","subjectToken":"s","experiment":{
            "experimentId":"e","status":"running","variants":[
            {"variantKey":"control","weight":82,"isHoldout":true},
            {"variantKey":"offer","weight":18,"isHoldout":false,"blockKey":"card"}]}})
    }

    #[test]
    fn framed_hmac_matches_known_vector_at_weight_boundary() {
        assert_eq!(
            assign_bucket(sample()).unwrap(),
            json!({
                "assigned":true,"experimentId":"e","variantKey":"offer","bucket":82,"isHoldout":false,"blockKey":"card",
                "exposureHash":"84f5d765dc866d417ec33f6d0705934c9abe244ea5311fb189b50229b7e3a680"
            })
        );
    }

    #[test]
    fn status_and_winner_routing() {
        let mut input = sample();
        for status in ["draft", "paused", "archived"] {
            input["experiment"]["status"] = json!(status);
            assert_eq!(
                assign_bucket(input.clone()).unwrap(),
                json!({"assigned":false,"status":status,"experimentId":"e","reason":"experiment_not_running"})
            );
        }
        input["experiment"]["status"] = json!("concluded");
        assert_eq!(
            assign_bucket(input.clone()).unwrap()["reason"],
            "winner_not_found"
        );
        input["experiment"]["winnerVariantKey"] = json!("control");
        let result = assign_bucket(input).unwrap();
        assert_eq!(result["variantKey"], "control");
        assert_eq!(result["bucket"], 0);
        assert!(result.get("blockKey").is_none());
    }

    #[test]
    fn rejects_ambiguous_fields_and_invalid_splits() {
        for path in [
            "/tenantId",
            "/tenantSecret",
            "/subjectToken",
            "/experiment/experimentId",
        ] {
            for text in ["", " \t\u{feff}", "a\0b"] {
                let mut input = sample();
                *input.pointer_mut(path).unwrap() = json!(text);
                assert!(assign_bucket(input).is_err());
            }
        }
        for weight in [-1.0, 0.5, 1.0, 101.0] {
            let mut input = sample();
            input["experiment"]["variants"][0]["weight"] = json!(weight);
            assert!(assign_bucket(input).is_err());
        }
        let mut input = sample();
        input["experiment"]["variants"][0]["variantKey"] = json!("offer");
        assert_eq!(
            assign_bucket(input).unwrap_err(),
            r#"Invalid experiment variants (e): duplicate variantKey "offer""#
        );
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LiftInput {
    #[serde(default)]
    guardrails: Guardrails,
    srm_alpha: Option<f64>,
    control: Arm,
    treatments: Vec<Arm>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Arm {
    variant_key: String,
    exposures: u64,
    orders: u64,
    accepts: u64,
    revenue_cents: u64,
    weight: Option<f64>,
    sum_squared_revenue_cents: Option<u64>,
    order_totals_cents: Option<Vec<u64>>,
}

const Z95: f64 = 1.959_963_984_540_054;

impl Arm {
    fn validate(&self) -> Result<(), String> {
        if blank(&self.variant_key)
            || self.accepts > self.orders
            || self.orders > self.exposures
            || (self.orders == 0 && self.revenue_cents != 0)
        {
            return Err("Invalid experiment arm".into());
        }
        if self
            .weight
            .is_some_and(|w| !w.is_finite() || w <= 0. || w > 100.)
        {
            return Err("Arm weights must be positive and at most 100".into());
        }
        let revenue = u128::from(self.revenue_cents);
        if let Some(totals) = &self.order_totals_cents {
            if totals.len() as u64 != self.orders
                || totals.iter().map(|&v| u128::from(v)).sum::<u128>() != revenue
            {
                return Err("Order totals must match orders and revenue".into());
            }
            if let Some(squares) = self.sum_squared_revenue_cents
                && totals.iter().map(|&v| u128::from(v).pow(2)).sum::<u128>() != u128::from(squares)
            {
                return Err("Squared revenue does not match order totals".into());
            }
        }
        if let Some(squares) = self.sum_squared_revenue_cents {
            let squares = u128::from(squares);
            if squares > revenue * revenue || squares * u128::from(self.orders) < revenue * revenue
            {
                return Err("Invalid squared revenue".into());
            }
        }
        Ok(())
    }

    fn rate(&self) -> f64 {
        self.orders as f64 / self.exposures.max(1) as f64
    }
    fn aov(&self) -> f64 {
        self.revenue_cents as f64 / self.orders.max(1) as f64
    }
    fn rps(&self) -> f64 {
        self.revenue_cents as f64 / self.exposures.max(1) as f64
    }

    fn wilson(&self) -> [f64; 2] {
        if self.exposures == 0 {
            return [0., 1.];
        }
        // Wilson score interval remains informative even at 0% and 100%.
        let n = self.exposures as f64;
        let rate = self.rate();
        let adjustment = Z95 * Z95 / n;
        let center = (rate + adjustment / 2.) / (1. + adjustment);
        let half = Z95 * ((rate * (1. - rate) + adjustment / 4.) / n).sqrt() / (1. + adjustment);
        [(center - half).max(0.), (center + half).min(1.)]
    }

    fn metrics(&self) -> Value {
        json!({
            "variantKey": self.variant_key,
            "checkoutCompletionRate": self.rate(),
            "attachRate": self.accepts as f64 / self.orders.max(1) as f64,
            "aovCents": self.aov(),
            "rpsCents": self.rps(),
            "conversionRateCI95": self.wilson()
        })
    }

    // Non-orders add zeros to RPS, so both metrics use the same sum of squares.
    fn variance_of_mean(&self, count: u64) -> Option<f64> {
        if count < 2 {
            return None;
        }
        let squares = match self.sum_squared_revenue_cents {
            Some(s) => u128::from(s),
            None => self
                .order_totals_cents
                .as_ref()?
                .iter()
                .map(|&v| u128::from(v).pow(2))
                .sum(),
        };
        let revenue_squared = u128::from(self.revenue_cents).pow(2);
        let n = count as f64;
        // Subtract in integer space so nearly constant order values retain precision.
        let centered = match squares.checked_mul(u128::from(count)) {
            Some(product) => (product - revenue_squared) as f64 / n,
            None => squares as f64 - revenue_squared as f64 / n,
        };
        (centered > 0.).then(|| centered / (n * (n - 1.)))
    }

    fn compare(&self, control: &Arm, guardrails: &Guardrails, srm: bool) -> Value {
        let (n, m) = (self.exposures as f64, control.exposures as f64);
        let (p, q) = (self.rate(), control.rate());
        let diff = p - q;
        let z = if n == 0. || m == 0. {
            0.
        } else {
            let pooled = (self.orders as f64 + control.orders as f64) / (n + m);
            let se = (pooled * (1. - pooled) * (1. / n + 1. / m)).sqrt();
            if se == 0. { 0. } else { diff / se }
        };
        let probability = libm::erfc(z.abs() / std::f64::consts::SQRT_2);
        let [l1, u1] = control.wilson();
        let [l2, u2] = self.wilson();
        let lo = (diff - (p - l2).hypot(u1 - q)).clamp(-1., 1.);
        let hi = (diff + (u2 - p).hypot(q - l1)).clamp(-1., 1.);
        let mut result = self.metrics();
        let reasons = guardrails.reasons(control, self, srm);
        result["guardrailsPassed"] = json!(reasons.is_empty());
        result["guardrailReasons"] = json!(reasons);
        result["bayesianWinProbability"] = json!(win_probability(
            Posterior::new(self.orders, self.exposures),
            Posterior::new(control.orders, control.exposures),
        ));
        result["conversionLiftAbs"] = json!(diff);
        result["conversionLiftRel"] = json!((q > 0.).then(|| diff / q));
        for (metric, lift, n, m) in [
            (
                "aov",
                self.aov() - control.aov(),
                self.orders,
                control.orders,
            ),
            (
                "rps",
                self.rps() - control.rps(),
                self.exposures,
                control.exposures,
            ),
        ] {
            let test = self
                .variance_of_mean(n)
                .zip(control.variance_of_mean(m))
                .map(|(a, b)| welch(lift, a, b, n, m));
            result[format!("{metric}LiftCents")] = json!(lift);
            result[format!("{metric}LiftPValue")] = json!(test.map(|(p, _)| p));
            result[format!("{metric}LiftCI95Cents")] = json!(test.map(|(_, ci)| ci));
        }
        result["zScore"] = json!(z);
        result["pValue"] = json!(probability);
        result["conversionLiftCI95"] = json!([lo, hi]);
        result["isStatisticallySignificant"] = json!(probability < 0.05);
        result
    }
}

// Continued fraction for the regularized incomplete beta, evaluated on
// the faster-converging side of the distribution by student_tail.
fn beta_fraction(a: f64, b: f64, x: f64) -> f64 {
    fn nonzero(value: f64) -> f64 {
        if value.abs() < 1e-300 {
            1e-300_f64.copysign(value)
        } else {
            value
        }
    }
    let mut c = 1.;
    let mut d = 1. / nonzero(1. - (a + b) * x / (a + 1.));
    let mut value = d;
    for i in 1..=200 {
        let k = i as f64;
        let t = a + 2. * k;
        let even = k * (b - k) * x / ((t - 1.) * t);
        let odd = -(a + k) * (a + b + k) * x / (t * (t + 1.));
        let previous = value;
        for coefficient in [even, odd] {
            d = 1. / nonzero(1. + coefficient * d);
            c = nonzero(1. + coefficient / c);
            value *= c * d;
        }
        if (value - previous).abs() <= 1e-14 * value.abs() {
            break;
        }
    }
    value
}

// Two-sided Student probability I_{df/(df+t²)}(df/2, 1/2).
fn student_tail(t: f64, df: f64) -> f64 {
    if df > 1e7 {
        return libm::erfc(t.abs() / std::f64::consts::SQRT_2);
    }
    let a = df / 2.;
    let ratio = t * t / df;
    let x = 1. / (1. + ratio);
    let y = ratio / (1. + ratio);
    let scale = (libm::lgamma(a + 0.5) - libm::lgamma(a) - libm::lgamma(0.5) - a * ratio.ln_1p()
        + 0.5 * y.ln())
    .exp();
    if x < (a + 1.) / (a + 2.5) {
        scale * beta_fraction(a, 0.5, x) / a
    } else {
        1. - scale * beta_fraction(0.5, a, y) * 2.
    }
    .clamp(0., 1.)
}

fn welch(lift: f64, a: f64, b: f64, n: u64, m: u64) -> (f64, [f64; 2]) {
    let se = (a + b).sqrt();
    let df = (a + b).powi(2) / (a * a / (n - 1) as f64 + b * b / (m - 1) as f64);
    // df >= 1. The largest 97.5th percentile is 12.706… at df = 1.
    let (mut low, mut high) = (0., 13.);
    for _ in 0..48 {
        let mid = (low + high) / 2.;
        if student_tail(mid, df) > 0.05 {
            low = mid;
        } else {
            high = mid;
        }
    }
    let half = se * high;
    (student_tail(lift / se, df), [lift - half, lift + half])
}

// Chi-square survival Q(df/2, x/2). Advance from one or two degrees of
// freedom via Q(a+1,t) = Q(a,t) + exp(-t) * t^a / Gamma(a+1).
fn chi_square_tail(x: f64, df: usize) -> f64 {
    if !x.is_finite() {
        return if x.is_nan() {
            f64::NAN
        } else if x.is_sign_positive() {
            0.
        } else {
            1.
        };
    }
    if x == 0. {
        return 1.;
    }
    let t = x / 2.;
    let (mut k, mut tail) = if df.is_multiple_of(2) {
        (2, (-t).exp())
    } else {
        (1, libm::erfc(t.sqrt()))
    };
    while k < df {
        let a = k as f64 / 2.;
        tail += (a * t.ln() - t - libm::lgamma(a + 1.)).exp();
        k += 2;
    }
    tail.min(1.)
}

// In log-odds coordinates a Beta(a,b) density, including the Jacobian,
// peaks at log(a/b). Scale the peak to one and normalize by quadrature.
// Orient toward the smaller shape to preserve precision at extreme rates.
struct Posterior {
    mode: f64,
    scale: f64,
    smaller: f64,
    total: f64,
    direction: f64,
}

impl Posterior {
    fn new(orders: u64, exposures: u64) -> Self {
        let a = orders as f64 + 1.;
        let b = (exposures - orders) as f64 + 1.;
        Self {
            mode: (a / b).ln(),
            scale: (1. / a + 1. / b).sqrt(),
            smaller: a.min(b),
            total: a + b,
            direction: if a <= b { 1. } else { -1. },
        }
    }

    fn density(&self, log_odds: f64) -> f64 {
        let d = (log_odds - self.mode) * self.direction;
        let shift = self.smaller / self.total * d.exp_m1();
        (self.smaller * d - self.total * shift.ln_1p()).exp()
    }
}

// Twelve-point Gauss-Legendre rule, exploiting reflection about the midpoint.
fn integrate(low: f64, high: f64, f: impl Fn(f64) -> f64) -> f64 {
    let mid = (low + high) / 2.;
    let half = (high - low) / 2.;
    let mut sum = 0.;
    for (node, weight) in [
        (0.1252334085114689, 0.2491470458134028),
        (0.3678314989981802, 0.2334925365383548),
        (0.5873179542866175, 0.2031674267230659),
        (0.7699026741943047, 0.1600783285433462),
        (0.9041172563704749, 0.1069393259953184),
        (0.9815606342467192, 0.04717533638651183),
    ] {
        sum += weight * (f(mid - half * node) + f(mid + half * node));
    }
    half * sum
}

fn win_probability(treatment: Posterior, control: Posterior) -> f64 {
    if treatment.mode == control.mode && treatment.total == control.total {
        return 0.5;
    }
    // Resolve both peaks even with highly unequal sample sizes. At 64 local
    // scales even the slowest exponential tails (one shape = 1) are negligible.
    let mut knots = Vec::with_capacity(30);
    for arm in [&control, &treatment] {
        knots.push(arm.mode);
        for step in [1., 2., 4., 8., 16., 32., 64.] {
            knots.push(arm.mode - step * arm.scale);
            knots.push(arm.mode + step * arm.scale);
        }
    }
    knots.sort_unstable_by(f64::total_cmp);
    knots.dedup();
    let (mut control_mass, mut treatment_mass, mut wins) = (0., 0., 0.);
    for bounds in knots.windows(2) {
        let (low, high) = (bounds[0], bounds[1]);
        // Integrate f_t(x) F_c(x), reusing the control CDF up to this interval.
        wins += integrate(low, high, |x| {
            treatment.density(x) * (control_mass + integrate(low, x, |y| control.density(y)))
        });
        control_mass += integrate(low, high, |x| control.density(x));
        treatment_mass += integrate(low, high, |x| treatment.density(x));
    }
    (wins / (control_mass * treatment_mass)).clamp(0., 1.)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleSizeInput {
    baseline_rate: f64,
    mde_relative: Option<f64>,
    mde_absolute: Option<f64>,
    alpha: Option<f64>,
    power: Option<f64>,
    control_weight: Option<f64>,
    treatment_weight: Option<f64>,
    daily_traffic: Option<u64>,
}

// Solve P(Z > z) = tail without subtracting a small tail from one.
fn normal_critical(tail: f64) -> f64 {
    let (mut low, mut high) = (-40., 40.);
    for _ in 0..64 {
        let mid = (low + high) / 2.;
        if libm::erfc(mid / std::f64::consts::SQRT_2) > 2. * tail {
            low = mid;
        } else {
            high = mid;
        }
    }
    high
}

pub fn compute_sample_size<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    let req = SampleSizeInput::deserialize(input)
        .map_err(|e| crate::input_error(e, "Invalid sample size input"))?;
    let p = req.baseline_rate;
    let delta = match (req.mde_relative, req.mde_absolute) {
        (Some(relative), None) => p * relative,
        (None, Some(absolute)) => absolute,
        _ => return Err("Provide exactly one of mdeRelative or mdeAbsolute".into()),
    };
    let q = p + delta;
    let alpha = req.alpha.unwrap_or(0.05);
    let power = req.power.unwrap_or(0.8);
    let control = req.control_weight.unwrap_or(1.);
    let treatment = req.treatment_weight.unwrap_or(1.);
    if !(0. < p
        && p < q
        && q < 1.
        && 0. < alpha
        && alpha < power
        && 0.5 < power
        && power < 1.
        && control > 0.
        && treatment > 0.
        && req.daily_traffic != Some(0))
    {
        return Err("Invalid sample size parameters".into());
    }

    // Two-sided pooled Z test under H0, unpooled variance under H1.
    let ratio = treatment / control;
    let pooled = p + delta * (ratio / (1. + ratio));
    let null_sd = (pooled * (1. - pooled) * (1. + 1. / ratio)).sqrt();
    let alt_sd = (p * (1. - p) + q * (1. - q) / ratio).sqrt();
    let numerator = normal_critical(alpha / 2.) * null_sd - normal_critical(power) * alt_sd;
    if !numerator.is_finite() || numerator <= 0. {
        return Err("Invalid sample size parameters".into());
    }
    let n = (numerator / delta).powi(2);
    let m = n * ratio;
    if !(n > 0. && m > 0. && n.ceil() + m.ceil() <= 9_007_199_254_740_991.) {
        return Err("Sample size exceeds safe integer range".into());
    }
    let (n, m) = (n.ceil() as u64, m.ceil() as u64);
    let mut result = json!({"controlExposures":n,"treatmentExposures":m,"totalExposures":n+m});
    if let Some(traffic) = req.daily_traffic {
        result["estimatedDays"] = json!((n + m).div_ceil(traffic));
    }
    Ok(result)
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Guardrails {
    min_exposures_per_arm: u64,
    min_conversions_per_arm: u64,
    min_win_probability: Option<f64>,
}

impl Guardrails {
    fn reasons(&self, control: &Arm, treatment: &Arm, srm: bool) -> Vec<&'static str> {
        let mut reasons = Vec::new();
        if srm {
            reasons.push("srm_detected");
        }
        if control.exposures < self.min_exposures_per_arm {
            reasons.push("insufficient_control_exposures");
        }
        if treatment.exposures < self.min_exposures_per_arm {
            reasons.push("insufficient_treatment_exposures");
        }
        if control.orders < self.min_conversions_per_arm {
            reasons.push("insufficient_control_conversions");
        }
        if treatment.orders < self.min_conversions_per_arm {
            reasons.push("insufficient_treatment_conversions");
        }
        reasons
    }
}

pub fn compute_experiment_lift<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    let LiftInput {
        control,
        treatments,
        srm_alpha,
        guardrails,
    } = LiftInput::deserialize(input).map_err(|e| crate::input_error(e, "Invalid lift input"))?;
    // The win threshold is a decision criterion, separate from sample quality.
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
    let arms = std::iter::once(&control).chain(treatments.iter());
    let mut keys = HashSet::new();
    let mut total = 0.;
    let mut weights = 0.;
    for arm in arms.clone() {
        arm.validate()?;
        if !keys.insert(&arm.variant_key) {
            return Err("Duplicate arm variantKey".into());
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
    let srm_p = (total > 0.).then(|| {
        let chi_square = arms
            .map(|arm| {
                let expected = total * arm.weight.unwrap_or(1.) / weights;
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
    Ok(json!({
        "control": control.metrics(),
        "treatments": treatments.iter().map(|a| a.compare(&control, &guardrails, srm)).collect::<Vec<_>>(),
        "srmDetected": srm,
        "srmPValue": srm_p
    }))
}

#[cfg(test)]
mod lift_tests {
    #[test]
    fn posterior_quadrature_matches_exact_order_statistic_probabilities() {
        // P(X > Y) via the hypergeometric CDF for two uniform order statistics.
        for (k, n, l, m, expected) in [
            (0, 0, 0, 0, 0.5),
            (2, 3, 1, 3, 0.7571428571428571),
            (100, 1000, 90, 1000, 0.7765692893010525),
            (1, 100, 3, 500, 0.8021491360743545),
            (33, 200, 77, 411, 0.2604028932363043),
            (0, 99, 0, 299, 0.75),
            (0, 999_999_999, 0, 2_999_999_999, 0.75),
            (400_000, 999_998, 0, 0, 0.400001),
        ] {
            let p = win_probability(Posterior::new(k, n), Posterior::new(l, m));
            let q = win_probability(Posterior::new(l, m), Posterior::new(k, n));
            assert!(
                (p - expected).abs() < 1e-11,
                "{k}/{n} vs {l}/{m}: got {p}, expected {expected}"
            );
            assert!((q + p - 1.).abs() < 1e-11, "p={p}, q={q}");
        }
    }

    #[test]
    fn sample_sizes_round_each_arm_and_days_up() {
        let result = compute_sample_size(json!({"baselineRate":0.1,"mdeRelative":0.2})).unwrap();
        assert_eq!(
            result,
            json!({"controlExposures":3841,"treatmentExposures":3841,"totalExposures":7682})
        );
        let result=compute_sample_size(json!({"baselineRate":0.1,"mdeAbsolute":0.02,"controlWeight":25,"treatmentWeight":75,"dailyTraffic":1000})).unwrap();
        assert_eq!(
            result,
            json!({"controlExposures":2600,"treatmentExposures":7800,"totalExposures":10400,"estimatedDays":11})
        );
        for input in [
            json!({"baselineRate":0.1}),
            json!({"baselineRate":0.1,"mdeRelative":0.2,"mdeAbsolute":0.02}),
            json!({"baselineRate":0.1,"mdeRelative":0.2,"dailyTraffic":0}),
            json!({"baselineRate":0.9,"mdeRelative":0.2}),
            json!({"baselineRate":0.01,"mdeAbsolute":0.49,"alpha":0.05,"power":0.5}),
            json!({"baselineRate":0.01,"mdeAbsolute":0.49,"alpha":0.05,"power":0.15,"controlWeight":10,"treatmentWeight":1}),
        ] {
            assert!(compute_sample_size(input).is_err());
        }
    }

    #[test]
    fn dead_arm_zero_exposures_flags_srm() {
        let out = compute_experiment_lift(json!({
            "control": {"variantKey": "control", "exposures": 10000, "orders": 500, "accepts": 0, "revenueCents": 500000, "weight": 50},
            "treatments": [{"variantKey": "v1", "exposures": 0, "orders": 0, "accepts": 0, "revenueCents": 0, "weight": 50}]
        }))
        .unwrap();
        assert_eq!(out["srmDetected"], json!(true));
        assert!(out["srmPValue"].as_f64().unwrap() < 1e-12);
    }

    use super::*;
    fn arm(key: &str, n: u64, k: u64, revenue: u64) -> Value {
        json!({"variantKey":key,"exposures":n,"orders":k,"accepts":k/2,"revenueCents":revenue})
    }
    fn close(number: &Value, expected: f64) {
        assert!(
            (number.as_f64().unwrap() - expected).abs() < 1e-12,
            "got {number}, expected {expected}"
        );
    }

    #[test]
    fn conversion_uses_pooled_test_and_newcombe_interval() {
        let result = compute_experiment_lift(
            json!({"control":arm("a",1000,100,100000),"treatments":[arm("b",1000,150,180000)]}),
        )
        .unwrap();
        let b = &result["treatments"][0];
        for (name, value) in [
            ("checkoutCompletionRate", 0.15),
            ("attachRate", 0.5),
            ("aovCents", 1200.),
            ("rpsCents", 180.),
            ("conversionLiftAbs", 0.05),
            ("conversionLiftRel", 0.5),
            ("aovLiftCents", 200.),
            ("rpsLiftCents", 80.),
            ("zScore", 3.3806170189140663),
            ("pValue", 0.000723232716430194),
        ] {
            close(&b[name], value);
        }
        close(&b["conversionLiftCI95"][0], 0.02104619704533231);
        assert_eq!(b["isStatisticallySignificant"], true);
        assert_eq!(result["srmDetected"], false);
        close(&result["srmPValue"], 1.);
    }

    #[test]
    fn srm_uses_expected_split_and_all_arms() {
        let mut input = json!({"control":arm("a",80,0,0),"treatments":[arm("b",20,0,0)]});
        let result = compute_experiment_lift(input.clone()).unwrap();
        assert_eq!(result["srmDetected"], true);
        close(&result["srmPValue"], 1.9731752900754e-9);
        assert_eq!(result["treatments"][0]["conversionLiftRel"], Value::Null);
        close(&result["treatments"][0]["pValue"], 1.);
        input["control"]["weight"] = json!(80);
        input["treatments"][0]["weight"] = json!(20);
        close(&compute_experiment_lift(input).unwrap()["srmPValue"], 1.);
        let result = compute_experiment_lift(
            json!({"control":arm("a",30,1,100),"treatments":[arm("b",20,1,100),arm("c",10,1,100)]}),
        )
        .unwrap();
        close(&result["srmPValue"], (-5_f64).exp());
        assert_eq!(result["treatments"][1]["variantKey"], "c");
    }

    #[test]
    fn validates_revenue_and_arm_consistency() {
        let mut input = json!({"control":arm("a",2,2,300),"treatments":[arm("b",3,1,50)]});
        input["control"]["orderTotalsCents"] = json!([100, 200]);
        input["control"]["sumSquaredRevenueCents"] = json!(50000);
        assert!(compute_experiment_lift(input.clone()).is_ok());
        for (key, value) in [
            ("exposures", json!(1)),
            ("weight", json!(50)),
            ("sumSquaredRevenueCents", json!(49999)),
            ("orderTotalsCents", json!([100, 199])),
            ("variantKey", json!("b")),
        ] {
            let mut invalid = input.clone();
            invalid["control"][key] = value;
            assert!(compute_experiment_lift(invalid).is_err());
        }
    }

    #[test]
    fn extreme_srm_and_nonfinite_weights() {
        let mut input = json!({"control":arm("a",1,0,0),"treatments":[arm("b",50,0,0),arm("c",25,0,0),arm("d",25,0,0)]});
        input["control"]["weight"] = json!(1e-320);
        for (i, w) in [50, 25, 25].iter().enumerate() {
            input["treatments"][i]["weight"] = json!(w);
        }
        let result = compute_experiment_lift(input).unwrap();
        close(&result["srmPValue"], 0.);
        assert_eq!(result["srmDetected"], true);
        assert!(chi_square_tail(f64::NAN, 3).is_nan());
        assert_eq!(chi_square_tail(f64::NEG_INFINITY, 3), 1.);
        for weight in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut a: Arm = serde_json::from_value(arm("a", 1, 0, 0)).unwrap();
            a.weight = Some(weight);
            assert!(a.validate().is_err());
        }
    }

    #[test]
    fn srm_threshold_is_separate_from_conversion_significance() {
        let mut input = json!({"control":arm("a",65,0,0),"treatments":[arm("b",35,0,0)]});
        let result = compute_experiment_lift(input.clone()).unwrap();
        close(&result["srmPValue"], 0.00269979606326019);
        assert_eq!(result["srmDetected"], false);
        input["srmAlpha"] = json!(0.01);
        assert_eq!(
            compute_experiment_lift(input.clone()).unwrap()["srmDetected"],
            true
        );
        for invalid in [-0.01, 0., 1., 1.1] {
            input["srmAlpha"] = json!(invalid);
            assert!(compute_experiment_lift(input.clone()).is_err());
        }
    }

    #[test]
    fn new_experiments_are_neutral_and_accepts_require_orders() {
        for n in [0, 10] {
            let result = compute_experiment_lift(
                json!({"control":arm("a",n,n,0),"treatments":[arm("b",0,0,0)]}),
            )
            .unwrap();
            if n == 0 {
                assert_eq!(result["srmPValue"], Value::Null);
            } else {
                close(&result["srmPValue"], 0.001565402258002549);
            }
            assert_eq!(result["srmDetected"], false);
            let b = &result["treatments"][0];
            for field in [
                "checkoutCompletionRate",
                "attachRate",
                "aovCents",
                "rpsCents",
                "zScore",
            ] {
                close(&b[field], 0.);
            }
            close(&b["pValue"], 1.);
            assert_eq!(b["isStatisticallySignificant"], false);
            assert_eq!(b["conversionRateCI95"], json!([0., 1.]));
        }
        for k in [0, 1] {
            let mut a = arm("a", 10, k, 0);
            a["accepts"] = json!(k + 1);
            assert!(
                compute_experiment_lift(json!({"control":a,"treatments":[arm("b",10,1,0)]}))
                    .is_err()
            );
        }
    }

    #[test]
    fn newcombe_bounds_at_small_samples_and_extremes() {
        for (n, a, b) in [(5, 1, 4), (10, 0, 0), (10, 0, 10), (10, 10, 0)] {
            let result = compute_experiment_lift(
                json!({"control":arm("a",n,a,0),"treatments":[arm("b",n,b,0)]}),
            )
            .unwrap();
            let ci = &result["treatments"][0]["conversionLiftCI95"];
            let (lo, hi) = (ci[0].as_f64().unwrap(), ci[1].as_f64().unwrap());
            assert!(lo >= -1. && hi <= 1. && lo < hi);
            if n == 5 {
                close(&ci[0], -0.0002846833475537158);
                close(&ci[1], 0.8316140867617601);
            }
        }
    }

    #[test]
    fn welch_uses_orders_for_aov_and_zero_filled_exposures_for_rps() {
        let mut a = arm("a", 3, 2, 4);
        let mut b = arm("b", 3, 2, 8);
        a["orderTotalsCents"] = json!([1, 3]);
        b["sumSquaredRevenueCents"] = json!(34);
        let result = compute_experiment_lift(json!({"control":a,"treatments":[b]})).unwrap();
        let t = &result["treatments"][0];
        // AOV has 2 degrees of freedom. RPS has 3.29756 after adding zeros.
        close(&t["aovLiftPValue"], 0.29289321881345265);
        close(&t["rpsLiftPValue"], 0.485249118746095);
        for (key, lo, hi) in [
            ("aovLiftCI95Cents", -4.08486984459, 8.08486984459),
            ("rpsLiftCI95Cents", -3.80987141705, 6.47653808372),
        ] {
            assert!((t[key][0].as_f64().unwrap() - lo).abs() < 1e-9);
            assert!((t[key][1].as_f64().unwrap() - hi).abs() < 1e-9);
        }
    }

    #[test]
    fn welch_fields_are_explicitly_null_without_variance() {
        let mut a = arm("a", 2, 2, 4);
        a["orderTotalsCents"] = json!([1, 3]);
        for totals in [None, Some(vec![1]), Some(vec![1, 1])] {
            let n = totals.as_ref().map_or(2, Vec::len) as u64;
            let mut b = arm("b", n, n, n);
            b["orderTotalsCents"] = json!(totals);
            let result = compute_experiment_lift(json!({"control":a,"treatments":[b]})).unwrap();
            for key in [
                "aovLiftPValue",
                "rpsLiftPValue",
                "aovLiftCI95Cents",
                "rpsLiftCI95Cents",
            ] {
                assert_eq!(result["treatments"][0].get(key), Some(&Value::Null));
            }
        }
    }
}
