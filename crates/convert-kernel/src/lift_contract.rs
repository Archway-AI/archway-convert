//! Versioned, zero-coupling lift-math contract shared across the Archway Estate.
//!
//! The envelope wraps the experiment math in `crate::experiments` without duplicating any formula. A request is
//! the ordinary lift (or sample-size) input object plus a top-level `contractVersion` field; the response is
//! `{ "contractVersion": "1.0.0", "result": <result> }`.

use serde_json::{Map, Value, json};

pub const LIFT_CONTRACT_VERSION: &str = "1.0.0";

fn open(input: &str) -> Result<Value, String> {
    let mut value: Value = serde_json::from_str(input).map_err(|_| "invalid_json".to_string())?;
    let Some(object) = value.as_object_mut() else {
        return Err("Invalid lift contract request".into());
    };
    check_version(object)?;
    Ok(value)
}

fn check_version(object: &mut Map<String, Value>) -> Result<(), String> {
    match object.remove("contractVersion") {
        Some(Value::String(version)) if version == LIFT_CONTRACT_VERSION => Ok(()),
        Some(Value::String(version)) => Err(format!(
            "Unsupported contractVersion {version:?}; expected {LIFT_CONTRACT_VERSION:?}"
        )),
        _ => Err(format!(
            "Missing contractVersion; expected {LIFT_CONTRACT_VERSION:?}"
        )),
    }
}

fn seal(result: Value) -> Value {
    json!({ "contractVersion": LIFT_CONTRACT_VERSION, "result": result })
}

/// Validates `contractVersion`, then delegates the remaining payload to `compute_experiment_lift`.
pub fn evaluate_lift_envelope(input: &str) -> Result<Value, String> {
    crate::experiments::compute_experiment_lift(open(input)?).map(seal)
}

/// Validates `contractVersion`, then delegates the remaining payload to `compute_sample_size`.
pub fn compute_sample_size_envelope(input: &str) -> Result<Value, String> {
    crate::experiments::compute_sample_size(open(input)?).map(seal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::experiments::{compute_experiment_lift, compute_sample_size};

    fn arm(key: &str, n: u64, k: u64, revenue: u64) -> Value {
        json!({"variantKey":key,"exposures":n,"orders":k,"accepts":k/2,"revenueCents":revenue})
    }
    fn close(number: &Value, expected: f64) {
        let got = number.as_f64().unwrap();
        assert!(
            (got - expected).abs() < 1e-12,
            "got {got}, expected {expected}"
        );
    }
    fn lift(body: Value) -> Result<Value, String> {
        let mut request = body;
        request["contractVersion"] = json!("1.0.0");
        evaluate_lift_envelope(&request.to_string())
    }

    #[test]
    fn valid_v1_envelope_wraps_the_kernel_result_unchanged() {
        let body =
            json!({"control":arm("a",1000,100,100000),"treatments":[arm("b",1000,150,180000)]});
        let out = lift(body.clone()).unwrap();
        assert_eq!(out["contractVersion"], "1.0.0");
        assert_eq!(out["result"], compute_experiment_lift(body).unwrap());
        let b = &out["result"]["treatments"][0];
        close(&b["zScore"], 3.3806170189140663);
        close(&b["pValue"], 0.000723232716430194);
        close(&b["conversionLiftCI95"][0], 0.02104619704533231);
        assert_eq!(b["isStatisticallySignificant"], true);
    }

    #[test]
    fn rejects_unsupported_missing_and_malformed_versions() {
        let body = json!({"control":arm("a",10,1,100),"treatments":[arm("b",10,1,100)]});
        for version in [json!("2.0.0"), json!("1.0"), json!(1), Value::Null] {
            let mut request = body.clone();
            request["contractVersion"] = version;
            assert!(evaluate_lift_envelope(&request.to_string()).is_err());
        }
        assert!(
            evaluate_lift_envelope(&body.to_string())
                .unwrap_err()
                .contains("Missing contractVersion")
        );
        let mut request = body;
        request["contractVersion"] = json!("2.0.0");
        assert!(
            evaluate_lift_envelope(&request.to_string())
                .unwrap_err()
                .contains("Unsupported contractVersion")
        );
        assert_eq!(evaluate_lift_envelope("{").unwrap_err(), "invalid_json");
        assert!(evaluate_lift_envelope("[]").is_err());
        assert!(compute_sample_size_envelope(r#"{"baselineRate":0.1,"mdeRelative":0.2}"#).is_err());
    }

    #[test]
    fn detects_sample_ratio_mismatch() {
        let out = lift(json!({"control":arm("a",80,0,0),"treatments":[arm("b",20,0,0)]})).unwrap();
        assert_eq!(out["result"]["srmDetected"], true);
        close(&out["result"]["srmPValue"], 1.9731752900754e-9);
        assert_eq!(
            out["result"]["treatments"][0]["guardrailReasons"],
            json!(["srm_detected"])
        );
    }

    #[test]
    fn bayesian_win_probability_matches_exact_value() {
        let out = lift(json!({"control":arm("a",3,1,0),"treatments":[arm("b",3,2,0)]})).unwrap();
        close(
            &out["result"]["treatments"][0]["bayesianWinProbability"],
            53. / 70.,
        );
    }

    #[test]
    fn welch_aov_comparison_uses_order_totals() {
        let mut control = arm("a", 10, 4, 400);
        control["orderTotalsCents"] = json!([90, 100, 110, 100]);
        let mut treatment = arm("b", 10, 4, 600);
        treatment["orderTotalsCents"] = json!([140, 150, 160, 150]);
        let body = json!({"control":control,"treatments":[treatment]});
        let out = lift(body.clone()).unwrap();
        assert_eq!(out["result"], compute_experiment_lift(body).unwrap());
        let t = &out["result"]["treatments"][0];
        close(&t["aovLiftCents"], 50.);
        assert!(t["aovLiftPValue"].as_f64().unwrap() < 0.001);
        let ci = t["aovLiftCI95Cents"].as_array().unwrap();
        assert!(ci[0].as_f64().unwrap() > 0. && ci[1].as_f64().unwrap() > ci[0].as_f64().unwrap());
    }

    #[test]
    fn sample_size_envelope_has_parity_with_the_kernel() {
        let body = json!({"baselineRate":0.1,"mdeRelative":0.2});
        let mut request = body.clone();
        request["contractVersion"] = json!("1.0.0");
        let out = compute_sample_size_envelope(&request.to_string()).unwrap();
        assert_eq!(out["contractVersion"], "1.0.0");
        assert_eq!(out["result"], compute_sample_size(body).unwrap());
        assert_eq!(
            out["result"],
            json!({"controlExposures":3841,"treatmentExposures":3841,"totalExposures":7682})
        );
        let weighted = json!({"contractVersion":"1.0.0","baselineRate":0.1,"mdeAbsolute":0.02,"controlWeight":25,"treatmentWeight":75,"dailyTraffic":1000});
        assert_eq!(
            compute_sample_size_envelope(&weighted.to_string()).unwrap()["result"],
            json!({"controlExposures":2600,"treatmentExposures":7800,"totalExposures":10400,"estimatedDays":11})
        );
        let invalid = json!({"contractVersion":"1.0.0","baselineRate":0.1});
        assert!(compute_sample_size_envelope(&invalid.to_string()).is_err());
    }
}
