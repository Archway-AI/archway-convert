use convert_kernel::rules::evaluate_ruleset;
use std::time::{Duration, Instant};

fn main() {
    let request = std::io::read_to_string(std::io::stdin()).unwrap();
    let mut elapsed = Duration::ZERO;
    for i in 0..120 {
        let start = Instant::now();
        let result = evaluate_ruleset(&mut serde_json::Deserializer::from_str(&request)).unwrap();
        let duration = start.elapsed();
        assert_eq!(result["matchedRuleIds"].as_array().unwrap().len(), 100);
        assert_eq!(result["candidates"].as_array().unwrap().len(), 10);
        if i >= 20 {
            elapsed += duration;
        }
    }
    println!("{}", elapsed.as_secs_f64() * 1000.0 / 100.0);
}
