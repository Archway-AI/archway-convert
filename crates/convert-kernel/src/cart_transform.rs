//! Rules claim cart units in manifest order. Only complete sets consume inventory.
use crate::blank;
use serde::Deserialize;
use serde_json::{Value, json};

const MAX: u64 = 9_007_199_254_740_991;
const MAX_EXPANDED_ITEMS: usize = 150;
const MAX_OPERATIONS: usize = 2000;
const MAX_MERGED_ATTRIBUTES: usize = 32;
const INVALID: &str = "invalid_cart_transform";

#[derive(Deserialize)]
pub(crate) struct Request {
    pub(crate) cart: Cart,
    pub(crate) rules: Vec<Rule>,
}
#[derive(Deserialize)]
pub(crate) struct Cart {
    pub(crate) digits: Option<usize>,
    pub(crate) lines: Vec<Line>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Line {
    pub(crate) line_id: String,
    pub(crate) variant_id: String,
    pub(crate) product_id: Option<String>,
    pub(crate) quantity: u32,
    pub(crate) unit_price_cents: u64,
    pub(crate) total_cents: Option<u64>,
    #[serde(default)]
    pub(crate) tags: Vec<String>,
    #[serde(default)]
    pub(crate) attributes: Vec<Attribute>,
    #[serde(default)]
    pub(crate) has_selling_plan: bool,
}
#[derive(Deserialize)]
pub(crate) struct Attribute {
    pub(crate) key: String,
    pub(crate) value: String,
}
impl Line {
    fn total(&self) -> u64 {
        self.total_cents
            .unwrap_or_else(|| self.unit_price_cents.saturating_mul(self.quantity.into()))
    }
    /// The line total prorated to `n` units, rounded half up, so `cost(quantity) == total()`.
    fn cost(&self, n: u32) -> u64 {
        let quantity = u128::from(self.quantity);
        ((u128::from(self.total()) * u128::from(n) + quantity / 2) / quantity) as u64
    }
}
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Rule {
    LinesMerge {
        parent_variant_id: String,
        title: String,
        components: Option<Vec<Part>>,
        mix_and_match: Option<Mix>,
        discount_percent: Option<u32>,
        fixed_bundle_price_cents: Option<u64>,
        max_bundles_per_order: Option<u32>,
    },
    LineExpand {
        parent_variant_id: String,
        components: Vec<Component>,
    },
    LineUpdate {
        variant_id: String,
        pricing: Pricing,
        #[serde(default)]
        excluded_tags: Vec<String>,
        #[serde(default)]
        excluded_variant_ids: Vec<String>,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Part {
    pub(crate) variant_id: String,
    pub(crate) quantity: u32,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Mix {
    #[serde(default)]
    pub(crate) product_ids: Vec<String>,
    #[serde(default)]
    pub(crate) tags: Vec<String>,
    pub(crate) quantity: u32,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Component {
    pub(crate) merchandise_id: String,
    pub(crate) quantity: u32,
    pub(crate) weight_bps: Option<u32>,
    pub(crate) fixed_unit_price_cents: Option<u64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Pricing {
    pub(crate) percent_of_eligible_subtotal_bps: Option<u32>,
    pub(crate) min_cents: Option<u64>,
    pub(crate) max_cents: Option<u64>,
    pub(crate) tiers: Option<Vec<Tier>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Tier {
    pub(crate) min_subtotal_cents: u64,
    pub(crate) price_cents: u64,
}

fn price(cents: u64, digits: usize) -> Value {
    let scale = 10u64.pow(digits as u32);
    let amount = if digits == 0 {
        cents.to_string()
    } else {
        format!("{}.{:0digits$}", cents / scale, cents % scale)
    };
    json!({"adjustment":{"fixedPricePerUnit":{"amount":amount}}})
}

impl Pricing {
    fn calculate(&self, total: u64) -> Result<Option<u64>, String> {
        let min = self.min_cents.unwrap_or(0);
        let max = self.max_cents.unwrap_or(MAX);
        match (&self.tiers, self.percent_of_eligible_subtotal_bps) {
            (None, Some(bps)) if bps <= 10000 && min <= max && max <= MAX => Ok(Some(
                (((u128::from(total) * u128::from(bps) + 5000) / 10000) as u64).clamp(min, max),
            )),
            (Some(ts), None)
                if self.min_cents.is_none()
                    && self.max_cents.is_none()
                    && !ts.is_empty()
                    && ts
                        .windows(2)
                        .all(|w| w[0].min_subtotal_cents < w[1].min_subtotal_cents)
                    && ts
                        .iter()
                        .all(|t| t.price_cents <= MAX && t.min_subtotal_cents <= MAX) =>
            {
                Ok(ts
                    .iter()
                    .rev()
                    .find(|t| total >= t.min_subtotal_cents)
                    .map(|t| t.price_cents))
            }
            _ => Err(INVALID.into()),
        }
    }
}

// First reserve fixed prices. Weights describe shares of the remaining parent
// price. A split into two adjacent prices preserves indivisible component cents.
fn expand(components: &[Component], line: &Line, digits: usize) -> Result<Value, String> {
    let count = u64::from(line.quantity);
    if !line.total().is_multiple_of(count) {
        return Err(INVALID.into());
    }
    let mut remaining = line.total() / count;
    for c in components {
        if let Some(unit) = c.fixed_unit_price_cents {
            remaining = remaining
                .checked_sub(unit.saturating_mul(c.quantity.into()))
                .ok_or(INVALID)?;
        }
    }
    let mut amounts = vec![0; components.len()];
    let mut ranks = Vec::new();
    let mut extra = remaining;
    for (i, c) in components.iter().enumerate() {
        if let Some(bps) = c.weight_bps {
            let product = u128::from(remaining) * u128::from(bps);
            amounts[i] = (product / 10000) as u64;
            extra -= amounts[i];
            ranks.push((10000 - product % 10000, i));
        } else if let Some(unit) = c.fixed_unit_price_cents {
            amounts[i] = unit * u64::from(c.quantity)
        }
    }
    if extra > ranks.len() as u64 {
        return Err(INVALID.into());
    }
    ranks.sort_unstable();
    for (_, i) in ranks.into_iter().take(extra as usize) {
        amounts[i] += 1
    }
    let mut items = Vec::new();
    for (c, amount) in components.iter().zip(amounts) {
        let q = u64::from(c.quantity);
        let high = amount % q;
        for (units, unit) in [(q - high, amount / q), (high, amount / q + 1)] {
            if units > 0 {
                items.push(
                    json!({"merchandiseId":c.merchandise_id,"quantity":units,"price":price(unit,digits)}),
                )
            }
        }
    }
    if items.len() > MAX_EXPANDED_ITEMS {
        return Err("too_many_expanded_items".into());
    }
    Ok(json!({"lineExpand":{"cartLineId":line.line_id,"expandedCartItems":items}}))
}

fn attributes(lines: &[Line], taken: &[u32]) -> Vec<Value> {
    let mut attrs: Vec<(&str, Option<&str>)> = Vec::new();
    for (l, _) in lines.iter().zip(taken).filter(|(_, n)| **n > 0) {
        for a in &l.attributes {
            if blank(&a.key)
                || a.key.starts_with('_')
                || a.key.len() > 255
                || a.value.len() > 255
                || a.key
                    .chars()
                    .chain(a.value.chars())
                    .any(crate::unsafe_text_char)
            {
                continue;
            }
            if let Some((_, v)) = attrs.iter_mut().find(|(k, _)| *k == a.key) {
                if *v != Some(&a.value) {
                    *v = None
                }
            } else if attrs.len() < MAX_MERGED_ATTRIBUTES {
                attrs.push((&a.key, Some(&a.value)))
            }
        }
    }
    attrs
        .into_iter()
        .filter_map(|(k, v)| v.map(|s| json!({"key":k,"value":s})))
        .collect()
}

fn push(operations: &mut Vec<Value>, operation: Value) -> Result<(), String> {
    if operations.len() >= MAX_OPERATIONS {
        return Err("too_many_operations".into());
    }
    operations.push(operation);
    Ok(())
}

fn take(
    lines: &[Line],
    order: &[usize],
    available: &[u32],
    taken: &mut [u32],
    mut needed: u32,
    matches: impl Fn(&Line) -> bool,
) -> bool {
    for &i in order {
        let l = &lines[i];
        if matches(l) {
            let count = needed.min(available[i] - taken[i]);
            taken[i] += count;
            needed -= count;
            if needed == 0 {
                return true;
            }
        }
    }
    false
}

// PercentageDecrease is the only merge price primitive. Carry enough decimal
// digits to round back to the requested cents even at MAX safe integer.
fn decrease(total: u64, target: u64) -> String {
    let scale = 1_000_000_000_000_000u128;
    let n = (u128::from(total - target) * 100 * scale + u128::from(total) / 2) / u128::from(total);
    format!("{}.{:015}", n / scale, n % scale)
        .trim_end_matches('0')
        .trim_end_matches('.')
        .into()
}

pub(crate) fn evaluate(
    Request {
        cart: Cart { mut lines, digits },
        rules,
    }: Request,
) -> Result<Value, String> {
    let digits = digits.unwrap_or(2);
    if digits > 4 {
        return Err(INVALID.into());
    }
    lines.sort_unstable_by(|a, b| crate::utf16_cmp(&a.line_id, &b.line_id));
    if lines.windows(2).any(|w| w[0].line_id == w[1].line_id)
        || lines.iter().any(|l| {
            blank(&l.line_id)
                || blank(&l.variant_id)
                || l.quantity == 0
                || l.unit_price_cents.saturating_mul(l.quantity.into()) > MAX
                || l.total() > MAX
        })
    {
        return Err(INVALID.into());
    }
    // Subscription lines cannot be targeted by Shopify Cart Transform operations,
    // though they remain part of the cart when computing protection subtotals.
    let mut available: Vec<_> = lines
        .iter()
        .map(|l| if l.has_selling_plan { 0 } else { l.quantity })
        .collect();
    // Prefer higher-priced eligible lines first (deterministic tie-break by line_id ASC)
    // so fixed-price bundles maximize shopper savings and never falsely fail on cheaper items.
    let mut order: Vec<usize> = (0..lines.len()).collect();
    order.sort_unstable_by(|&a, &b| {
        let price_a = lines[a].total() / u64::from(lines[a].quantity);
        let price_b = lines[b].total() / u64::from(lines[b].quantity);
        price_b.cmp(&price_a).then_with(|| a.cmp(&b))
    });
    let mut operations = Vec::new();
    for rule in rules {
        match rule {
            Rule::LineUpdate {
                variant_id,
                pricing,
                excluded_tags,
                excluded_variant_ids,
            } => {
                if blank(&variant_id) {
                    return Err(INVALID.into());
                }
                let subtotal = lines
                    .iter()
                    .filter(|l| {
                        l.variant_id != variant_id
                            && !excluded_variant_ids.contains(&l.variant_id)
                            && !l.tags.iter().any(|t| excluded_tags.contains(t))
                    })
                    .fold(0u64, |s, l| s.saturating_add(l.total()));
                if subtotal > MAX {
                    return Err(INVALID.into());
                }
                if let Some(unit) = pricing.calculate(subtotal)? {
                    for (i, l) in lines.iter().enumerate() {
                        if l.variant_id == variant_id && available[i] == l.quantity {
                            push(
                                &mut operations,
                                json!({"lineUpdate":{"cartLineId":l.line_id,"price":price(unit,digits)}}),
                            )?;
                            available[i] = 0;
                        }
                    }
                }
            }
            Rule::LineExpand {
                parent_variant_id,
                components,
            } => {
                let weights = components
                    .iter()
                    .filter_map(|c| c.weight_bps)
                    .map(u64::from)
                    .sum::<u64>();
                if blank(&parent_variant_id)
                    || components.is_empty()
                    || components.len() > MAX_EXPANDED_ITEMS
                    || !matches!(weights, 0 | 10000)
                    || components.iter().any(|c| {
                        blank(&c.merchandise_id)
                            || !(1..=2000).contains(&c.quantity)
                            || c.weight_bps == Some(0)
                            || c.weight_bps.is_some() == c.fixed_unit_price_cents.is_some()
                            || c.fixed_unit_price_cents.is_some_and(|v| v > MAX)
                    })
                {
                    return Err(INVALID.into());
                }
                for (i, l) in lines.iter().enumerate() {
                    if l.variant_id == parent_variant_id && available[i] == l.quantity {
                        if !l.total().is_multiple_of(u64::from(l.quantity)) {
                            // An externally discounted parent line whose total is not evenly
                            // divisible across parent units cannot be expanded losslessly; skip
                            // this line rather than aborting unrelated cart transforms.
                            continue;
                        }
                        // A runtime failure (a parent discounted below its fixed components, or
                        // too many expanded items) skips only this line, never the whole run.
                        if let Ok(operation) = expand(&components, l, digits) {
                            push(&mut operations, operation)?;
                            available[i] = 0;
                        }
                    }
                }
            }
            Rule::LinesMerge {
                parent_variant_id,
                title,
                components,
                mix_and_match,
                discount_percent,
                fixed_bundle_price_cents,
                max_bundles_per_order,
            } => {
                if blank(&parent_variant_id)
                    || blank(&title)
                    || components.is_some() == mix_and_match.is_some()
                    || components.as_ref().is_some_and(|cs| {
                        cs.is_empty()
                            || cs
                                .iter()
                                .any(|p| blank(&p.variant_id) || !(1..=2000).contains(&p.quantity))
                    })
                    || mix_and_match.as_ref().is_some_and(|m| {
                        !(1..=2000).contains(&m.quantity)
                            || (m.tags.is_empty() && m.product_ids.is_empty())
                    })
                    || discount_percent
                        .is_some_and(|p| p > 100 || fixed_bundle_price_cents.is_some())
                    || fixed_bundle_price_cents.is_some_and(|v| v > MAX)
                    || max_bundles_per_order.is_some_and(|m| !(1..=2000).contains(&m))
                {
                    return Err(INVALID.into());
                }
                for _ in 0..max_bundles_per_order.unwrap_or(u32::MAX) {
                    let mut taken = vec![0; lines.len()];
                    let complete = if let Some(m) = &mix_and_match {
                        take(&lines, &order, &available, &mut taken, m.quantity, |l| {
                            l.product_id
                                .as_ref()
                                .is_some_and(|p| m.product_ids.contains(p))
                                || l.tags.iter().any(|t| m.tags.contains(t))
                        })
                    } else {
                        components.iter().flatten().all(|p| {
                            take(&lines, &order, &available, &mut taken, p.quantity, |l| {
                                l.variant_id == p.variant_id
                            })
                        })
                    };
                    if !complete {
                        break;
                    }
                    let mut total = 0u64;
                    let mut parts = Vec::new();
                    for (i, &n) in taken.iter().enumerate() {
                        if n == 0 {
                            continue;
                        }
                        if n > 2000 {
                            return Err(INVALID.into());
                        }
                        total = total.saturating_add(lines[i].cost(n));
                        parts.push(json!({"cartLineId":lines[i].line_id,"quantity":n}));
                    }
                    if total > MAX {
                        return Err(INVALID.into());
                    }
                    let pct = if let Some(target) = fixed_bundle_price_cents {
                        // Skip unprofitable fixed-price bundles instead of aborting unrelated
                        // rules; because candidates are chosen highest-price-first, no remaining
                        // combination for this rule can exceed target either.
                        if target > total {
                            break;
                        }
                        (target < total).then(|| decrease(total, target))
                    } else {
                        discount_percent.map(|p| p.to_string())
                    };
                    // Shopify executes at most one linesMerge per cartLineId and discards later
                    // operations referencing the same cartLineId; retire every touched line now.
                    for (i, &n) in taken.iter().enumerate() {
                        if n > 0 {
                            available[i] = 0;
                        }
                    }
                    let mut merge = json!({"parentVariantId":parent_variant_id,"title":title,"cartLines":parts,"attributes":attributes(&lines,&taken)});
                    if let Some(value) = pct {
                        merge["price"] = json!({"percentageDecrease":{"value":value}})
                    }
                    push(&mut operations, json!({"linesMerge":merge}))?;
                }
            }
        }
    }
    Ok(json!({"operations":operations}))
}

/// True when a rule prices in minor units, which only mean something in one currency.
pub(crate) fn has_monetary_amounts(rules: &[Rule]) -> bool {
    rules.iter().any(|rule| match rule {
        Rule::LinesMerge {
            fixed_bundle_price_cents,
            ..
        } => fixed_bundle_price_cents.is_some(),
        Rule::LineExpand { components, .. } => components
            .iter()
            .any(|c| c.fixed_unit_price_cents.is_some()),
        Rule::LineUpdate { pricing, .. } => {
            pricing.min_cents.is_some() || pricing.max_cents.is_some() || pricing.tiers.is_some()
        }
    })
}

pub fn evaluate_cart_transform<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    evaluate(Request::deserialize(input).map_err(|e| crate::input_error(e, INVALID))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(lines: Value, rules: Value) -> Result<Value, String> {
        let input = json!({"cart":{"lines":lines},"rules":rules});
        evaluate_cart_transform(&mut serde_json::Deserializer::from_str(&input.to_string()))
    }
    #[test]
    fn incomplete_groups_do_not_claim_inventory_and_each_line_merges_at_most_once() {
        let lines = json!([
            {"lineId":"l1","variantId":"v","quantity":5,"unitPriceCents":150},
            {"lineId":"l2","variantId":"v","quantity":2,"unitPriceCents":150}
        ]);
        let rules = json!([
            {"type":"lines_merge","title":"Incomplete","parentVariantId":"p","components":[{"variantId":"v","quantity":1},{"variantId":"w","quantity":1}]},
            {"type":"lines_merge","title":"Pair","parentVariantId":"p","components":[{"variantId":"v","quantity":2}],"fixedBundlePriceCents":200},
            {"type":"lines_merge","title":"Leftover","parentVariantId":"p","components":[{"variantId":"v","quantity":1}],"discountPercent":10},
            {"type":"line_update","variantId":"v","pricing":{"percentOfEligibleSubtotalBps":100}}
        ]);
        let result = run(lines, rules).unwrap();
        let operations = result["operations"].as_array().unwrap();
        // l1 and l2 each participate in at most one linesMerge; l1's leftover units cannot be
        // targeted by a second linesMerge (Shopify would silently discard the second op).
        assert_eq!(operations.len(), 2);
        assert_eq!(
            operations[0]["linesMerge"]["cartLines"],
            json!([{"cartLineId":"l1","quantity":2}])
        );
        assert_eq!(
            operations[1]["linesMerge"]["cartLines"],
            json!([{"cartLineId":"l2","quantity":2}])
        );
        for op in operations {
            assert_eq!(
                op["linesMerge"]["price"]["percentageDecrease"]["value"],
                "33.333333333333333"
            );
        }
    }
    #[test]
    fn skips_unprofitable_merges_indivisible_expands_and_subscription_lines() {
        let lines = json!([
            {"lineId":"sub","variantId":"shirt","quantity":2,"unitPriceCents":3000,"tags":["shirt"],"hasSellingPlan":true},
            {"lineId":"cheap","variantId":"shirt","quantity":2,"unitPriceCents":1000,"tags":["shirt"]},
            {"lineId":"parent","variantId":"bundle","quantity":3,"unitPriceCents":333,"totalCents":1000},
            {"lineId":"protect","variantId":"protect","quantity":1,"unitPriceCents":500}
        ]);
        let rules = json!([
            {"type":"lines_merge","title":"2 for 30","parentVariantId":"p","mixAndMatch":{"tags":["shirt"],"quantity":2},"fixedBundlePriceCents":3000},
            {"type":"line_expand","parentVariantId":"bundle","components":[{"merchandiseId":"a","quantity":1,"weightBps":10000}]},
            {"type":"line_update","variantId":"protect","pricing":{"percentOfEligibleSubtotalBps":250}}
        ]);
        let result = run(lines, rules).unwrap();
        let operations = result["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 1);
        // Eligible subtotal includes sub (6000) + cheap (2000) + parent (1000) = 9000 -> 2.5% = 225.
        assert_eq!(
            operations[0],
            json!({"lineUpdate":{"cartLineId":"protect","price":{"adjustment":{"fixedPricePerUnit":{"amount":"2.25"}}}}})
        );
    }
    const PROTECTION: &str = r#"{"type":"line_update","variantId":"protect","pricing":{"percentOfEligibleSubtotalBps":1000}}"#;
    fn protection_only(operations: &Value, amount: &str) {
        assert_eq!(
            operations["operations"],
            json!([{"lineUpdate":{"cartLineId":"protect","price":{"adjustment":{"fixedPricePerUnit":{"amount":amount}}}}}])
        );
    }
    #[test]
    fn enforces_shopify_150_expanded_item_cap_by_skipping_only_that_line() {
        let components: Vec<Value> = (0..100)
            .map(|i| json!({"merchandiseId":format!("m{i}"),"quantity":2,"weightBps":100}))
            .collect();
        let lines = json!([
            {"lineId":"p","variantId":"p","quantity":1,"unitPriceCents":101},
            {"lineId":"protect","variantId":"protect","quantity":1,"unitPriceCents":500}
        ]);
        let expand = json!({"type":"line_expand","parentVariantId":"p","components":components});
        let protection: Value = serde_json::from_str(PROTECTION).unwrap();
        for rules in [json!([expand, protection]), json!([protection, expand])] {
            // 10% of the eligible 1.01 parent subtotal.
            protection_only(&run(lines.clone(), rules).unwrap(), "0.10");
        }
    }
    #[test]
    fn a_parent_discounted_below_its_fixed_components_never_blocks_other_rules() {
        let lines = json!([
            {"lineId":"parent","variantId":"bundle","quantity":1,"unitPriceCents":500},
            {"lineId":"protect","variantId":"protect","quantity":1,"unitPriceCents":500},
            {"lineId":"a","variantId":"a","quantity":2,"unitPriceCents":1000}
        ]);
        let expand = json!({"type":"line_expand","parentVariantId":"bundle","components":[
            {"merchandiseId":"x","quantity":1,"fixedUnitPriceCents":1000}]});
        let protection: Value = serde_json::from_str(PROTECTION).unwrap();
        let merge = json!({"type":"lines_merge","title":"Pair","parentVariantId":"pair",
            "components":[{"variantId":"a","quantity":2}],"discountPercent":10});
        let result = run(lines, json!([expand, protection, merge])).unwrap();
        let operations = result["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 2);
        // 10% of parent 5.00 + pair 20.00.
        assert_eq!(
            operations[0],
            json!({"lineUpdate":{"cartLineId":"protect","price":{"adjustment":{"fixedPricePerUnit":{"amount":"2.50"}}}}})
        );
        assert_eq!(
            operations[1]["linesMerge"]["cartLines"],
            json!([{"cartLineId":"a","quantity":2}])
        );
    }
    #[test]
    fn monetary_rules_are_detected_by_their_minor_unit_amounts() {
        let typed = |rules: Value| -> Vec<Rule> { serde_json::from_value(rules).unwrap() };
        for rules in [
            json!([{"type":"lines_merge","title":"S","parentVariantId":"p","components":[{"variantId":"a","quantity":1}],"fixedBundlePriceCents":1}]),
            json!([{"type":"line_expand","parentVariantId":"p","components":[{"merchandiseId":"a","quantity":1,"fixedUnitPriceCents":0}]}]),
            json!([{"type":"line_update","variantId":"v","pricing":{"percentOfEligibleSubtotalBps":1,"minCents":0}}]),
            json!([{"type":"line_update","variantId":"v","pricing":{"percentOfEligibleSubtotalBps":1,"maxCents":9}}]),
            json!([{"type":"line_update","variantId":"v","pricing":{"tiers":[{"minSubtotalCents":0,"priceCents":1}]}}]),
        ] {
            assert!(has_monetary_amounts(&typed(rules.clone())), "{rules}");
        }
        for rules in [
            json!([{"type":"lines_merge","title":"S","parentVariantId":"p","components":[{"variantId":"a","quantity":1}],"discountPercent":10}]),
            json!([{"type":"line_expand","parentVariantId":"p","components":[{"merchandiseId":"a","quantity":1,"weightBps":10000}]}]),
            json!([{"type":"line_update","variantId":"v","pricing":{"percentOfEligibleSubtotalBps":250}}]),
        ] {
            assert!(!has_monetary_amounts(&typed(rules.clone())), "{rules}");
        }
    }
    #[test]
    fn expansion_conserves_minor_units_including_zero() {
        let rules = json!([{"type":"line_expand","parentVariantId":"p","components":[
            {"merchandiseId":"a","quantity":3,"weightBps":6421},
            {"merchandiseId":"b","quantity":2,"weightBps":3579}]}]);
        for amount in 0..300 {
            let lines =
                json!([{"lineId":"l","variantId":"p","quantity":2,"unitPriceCents":amount}]);
            let result = run(lines, rules.clone()).unwrap();
            let sum = result["operations"][0]["lineExpand"]["expandedCartItems"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| {
                    let unit = item["price"]["adjustment"]["fixedPricePerUnit"]["amount"]
                        .as_str()
                        .unwrap()
                        .replace('.', "")
                        .parse::<u64>()
                        .unwrap();
                    unit * item["quantity"].as_u64().unwrap()
                })
                .sum::<u64>();
            assert_eq!(sum, amount);
        }
    }
    fn bundle(quantity: u32, extra: Value) -> Value {
        let mut rule = json!({"type":"lines_merge","title":"Set","parentVariantId":"p",
            "components":[{"variantId":"v","quantity":quantity}]});
        rule.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        json!([rule])
    }
    fn discounted(quantity: u32, unit: u64, total: u64) -> Value {
        json!([{"lineId":"l","variantId":"v","quantity":quantity,"unitPriceCents":unit,"totalCents":total}])
    }
    #[test]
    fn partial_merges_prorate_an_externally_discounted_line_total() {
        let decrease = |lines: Value, rules: Value| {
            run(lines, rules).unwrap()["operations"][0]["linesMerge"]["price"]["percentageDecrease"]
                ["value"]
                .clone()
        };
        let fixed = |cents: u64| json!({"fixedBundlePriceCents": cents});
        // 2 of 4 units of a line discounted from 40.00 to 20.00 cost 10.00, so 5.00 is 50% off.
        assert_eq!(
            decrease(discounted(4, 1000, 2000), bundle(2, fixed(500))),
            "50"
        );
        // 2 of 3 units of a 10.00 line cost 6.67 (half up), so 6.00 is 67/667 off.
        assert_eq!(
            decrease(discounted(3, 333, 1000), bundle(2, fixed(600))),
            "10.044977511244378"
        );
        // Priced above the prorated 10.00, the bundle would be a markup, so nothing merges.
        assert_eq!(
            run(discounted(4, 1000, 2000), bundle(2, fixed(1500))).unwrap(),
            json!({"operations":[]})
        );
    }
    #[test]
    fn a_whole_line_costs_exactly_its_total() {
        for quantity in 1..=60u32 {
            for total in [0, 1, 7, 999, 1001, MAX] {
                let lines = discounted(quantity, total / u64::from(quantity), total);
                let rules = bundle(quantity, json!({"fixedBundlePriceCents": total}));
                let merge = &run(lines, rules).unwrap()["operations"][0]["linesMerge"];
                assert!(
                    merge.is_object() && merge.get("price").is_none(),
                    "{quantity} {total}"
                );
            }
        }
    }
    #[test]
    fn every_rule_kind_stops_at_the_operation_cap() {
        let lines = |n: usize| {
            Value::Array(
                (0..n)
                    .map(|i| json!({"lineId":format!("l{i:04}"),"variantId":"v","quantity":1,"unitPriceCents":100}))
                    .collect(),
            )
        };
        for rule in [
            json!({"type":"line_update","variantId":"v","pricing":{"percentOfEligibleSubtotalBps":100}}),
            json!({"type":"line_expand","parentVariantId":"v","components":[{"merchandiseId":"a","quantity":1,"weightBps":10000}]}),
            bundle(1, json!({"discountPercent":10}))[0].clone(),
        ] {
            let capped = run(lines(2000), json!([rule])).unwrap();
            assert_eq!(capped["operations"].as_array().unwrap().len(), 2000);
            assert_eq!(
                run(lines(2001), json!([rule])),
                Err("too_many_operations".into())
            );
        }
    }
    #[test]
    fn max_bundles_per_order_is_between_1_and_2000() {
        let lines = discounted(3, 100, 300);
        for max in [0, 2001, u64::from(u32::MAX)] {
            let rules = bundle(1, json!({"discountPercent":10,"maxBundlesPerOrder":max}));
            assert_eq!(run(lines.clone(), rules), Err(INVALID.into()), "{max}");
        }
        for max in [1, 2000] {
            let rules = bundle(1, json!({"discountPercent":10,"maxBundlesPerOrder":max}));
            assert!(run(lines.clone(), rules).is_ok(), "{max}");
        }
    }
    #[test]
    fn merged_attributes_drop_format_controls_and_stop_at_32() {
        let unsafe_chars = [
            '\u{202e}',
            '\u{2066}',
            '\u{2069}',
            '\u{200e}',
            '\u{200f}',
            '\u{2028}',
            '\u{2029}',
            '\u{feff}',
            '\u{ad}',
            '\u{e0041}',
            '\u{7}',
        ];
        let mut attributes: Vec<Value> = unsafe_chars
            .iter()
            .flat_map(|c| {
                [
                    json!({"key":format!("k{c}"),"value":"v"}),
                    json!({"key":"k","value":format!("v{c}")}),
                ]
            })
            .collect();
        attributes.extend((0..40).map(|i| json!({"key":format!("a{i:02}"),"value":"v"})));
        let lines = json!([{"lineId":"l","variantId":"v","quantity":1,"unitPriceCents":100,
            "attributes":attributes}]);
        let result = run(lines, bundle(1, json!({"discountPercent":10}))).unwrap();
        let expected: Vec<Value> = (0..32)
            .map(|i| json!({"key":format!("a{i:02}"),"value":"v"}))
            .collect();
        assert_eq!(
            result["operations"][0]["linesMerge"]["attributes"],
            json!(expected)
        );
    }
    #[test]
    fn invalid_prices_and_duplicate_ids_fail_closed() {
        let line = json!({"lineId":"id","variantId":"v","quantity":1,"unitPriceCents":100});
        assert!(run(json!([line, line]), json!([])).is_err());
        // A fixed remainder that cannot be placed skips the line instead of failing the run.
        assert_eq!(
            run(json!([line]),json!([{"type":"line_expand","parentVariantId":"v","components":[{"merchandiseId":"a","quantity":2,"fixedUnitPriceCents":45}]}])).unwrap(),
            json!({"operations":[]})
        );
        assert!(run(json!([line]),json!([{"type":"line_update","variantId":"v","pricing":{"tiers":[],"percentOfEligibleSubtotalBps":300}}])).is_err());
    }
}
