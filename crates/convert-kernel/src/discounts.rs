use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
pub(crate) struct Request {
    pub(crate) cart: Cart,
    pub(crate) discount: Rule,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Cart {
    pub(crate) currency_code: String,
    pub(crate) lines: Vec<Line>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Line {
    pub(crate) line_id: String,
    pub(crate) product_id: Option<String>,
    pub(crate) variant_id: String,
    #[serde(default)]
    pub(crate) collection_ids: Vec<String>,
    #[serde(default)]
    pub(crate) tags: Vec<String>,
    pub(crate) unit_price_cents: i64,
    pub(crate) quantity: i64,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Rule {
    pub(crate) currency_code: String,
    pub(crate) required_tag: Option<String>,
    pub(crate) excluded_tag: Option<String>,
    #[serde(default)]
    pub(crate) excluded_tags: Vec<String>,
    #[serde(default)]
    pub(crate) excluded_variant_ids: Vec<String>,
    pub(crate) required_collection_id: Option<String>,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) threshold_cents: Option<i64>,
    pub(crate) gift: Option<Gift>,
    pub(crate) buy_quantity: Option<i64>,
    pub(crate) get_quantity: Option<i64>,
    pub(crate) percent_off: Option<i64>,
    pub(crate) quantity: Option<i64>,
    pub(crate) fixed_price_cents: Option<i64>,
    #[serde(default)]
    pub(crate) buy_filter: LineFilter,
    #[serde(default)]
    pub(crate) get_filter: LineFilter,
    pub(crate) max_uses_per_order: Option<i64>,
    #[serde(default)]
    pub(crate) scope: Scope,
    pub(crate) product_ids: Option<Vec<String>>,
    pub(crate) tiers: Option<Vec<Tier>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LineFilter {
    pub(crate) required_tag: Option<String>,
    pub(crate) required_collection_id: Option<String>,
    pub(crate) product_ids: Option<Vec<String>>,
}

impl LineFilter {
    fn matches(&self, line: &Line) -> bool {
        self.required_tag
            .as_ref()
            .is_none_or(|tag| line.tags.contains(tag))
            && self
                .required_collection_id
                .as_ref()
                .is_none_or(|id| line.collection_ids.contains(id))
            && self
                .product_ids
                .as_ref()
                .is_none_or(|ids| line.product_id.as_ref().is_some_and(|id| ids.contains(id)))
    }
}

// A flat wire decoder avoids buffering the whole object in serde's internally
// tagged + flattened representation in the size-constrained discounts function.
impl Rule {
    fn take_offer(&mut self) -> Result<Offer, &'static str> {
        let error = "invalid_discount_input";
        let max_uses_per_order = self.max_uses_per_order;
        Ok(match self.kind.as_str() {
            "free_shipping" => Offer::FreeShipping {
                threshold_cents: self.threshold_cents.ok_or(error)?,
            },
            "free_gwp" => Offer::FreeGwp {
                threshold_cents: self.threshold_cents.ok_or(error)?,
                gift: self.gift.take().ok_or(error)?,
            },
            "bxgy" => Offer::Bxgy {
                buy_quantity: self.buy_quantity.ok_or(error)?,
                get_quantity: self.get_quantity.ok_or(error)?,
                percent_off: self.percent_off.ok_or(error)?,
                buy_filter: std::mem::take(&mut self.buy_filter),
                get_filter: std::mem::take(&mut self.get_filter),
                max_uses_per_order,
            },
            "bundle" => Offer::Bundle {
                quantity: self.quantity.ok_or(error)?,
                fixed_price_cents: self.fixed_price_cents.ok_or(error)?,
                buy_filter: std::mem::take(&mut self.buy_filter),
                get_filter: std::mem::take(&mut self.get_filter),
                max_uses_per_order,
            },
            "quantity_break" => Offer::QuantityBreak {
                scope: self.scope,
                tiers: self.tiers.take().ok_or(error)?,
                product_ids: self.product_ids.take(),
                max_uses_per_order,
            },
            "tiered_spend" => Offer::TieredSpend {
                tiers: self.tiers.take().ok_or(error)?,
            },
            _ => return Err(error),
        })
    }
}

enum Offer {
    FreeShipping {
        threshold_cents: i64,
    },
    FreeGwp {
        threshold_cents: i64,
        gift: Gift,
    },
    Bxgy {
        buy_quantity: i64,
        get_quantity: i64,
        percent_off: i64,
        buy_filter: LineFilter,
        get_filter: LineFilter,
        max_uses_per_order: Option<i64>,
    },
    Bundle {
        quantity: i64,
        fixed_price_cents: i64,
        buy_filter: LineFilter,
        get_filter: LineFilter,
        max_uses_per_order: Option<i64>,
    },
    QuantityBreak {
        scope: Scope,
        tiers: Vec<Tier>,
        product_ids: Option<Vec<String>>,
        max_uses_per_order: Option<i64>,
    },
    TieredSpend {
        tiers: Vec<Tier>,
    },
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Scope {
    #[default]
    PerVariant,
    PerProduct,
    MixAndMatch,
}

impl Scope {
    fn key(self, line: &Line) -> Option<&str> {
        match self {
            Self::PerVariant => Some(&line.variant_id),
            Self::PerProduct => line.product_id.as_deref().filter(|id| !crate::blank(id)),
            Self::MixAndMatch => Some(""),
        }
    }
}

// Both tier formats share a JSON decoder. Present fields must be integers (including zero).
fn integer<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    i64::deserialize(d).map(Some)
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Tier {
    #[serde(deserialize_with = "integer")]
    pub(crate) threshold_cents: Option<i64>,
    #[serde(deserialize_with = "integer")]
    pub(crate) min_quantity: Option<i64>,
    #[serde(deserialize_with = "integer")]
    pub(crate) percent_off: Option<i64>,
    #[serde(deserialize_with = "integer")]
    pub(crate) fixed_cents_off: Option<i64>,
    #[serde(deserialize_with = "integer")]
    pub(crate) fixed_unit_price_cents: Option<i64>,
}

enum Reward {
    Percent(i64),
    Fixed(i64),
    UnitPrice(i64),
}

impl Tier {
    fn reward(&self, quantity_break: bool) -> Result<Reward, &'static str> {
        let min = i64::from(quantity_break);
        match (
            self.percent_off,
            self.fixed_cents_off,
            self.fixed_unit_price_cents,
        ) {
            (Some(p), None, None) if (min..=100).contains(&p) => Ok(Reward::Percent(p)),
            (None, Some(c), None) if c >= min => Ok(Reward::Fixed(c)),
            (None, None, Some(c)) if quantity_break && c >= 0 => Ok(Reward::UnitPrice(c)),
            _ => Err("invalid_tiers"),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Gift {
    pub(crate) variant_id: String,
    pub(crate) quantity: i64,
    #[serde(default)]
    pub(crate) custom_attributes: Vec<Attribute>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Attribute {
    pub(crate) key: String,
    pub(crate) value: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome {
    #[serde(default)]
    pub(crate) free_shipping_unlocked: bool,
    pub(crate) total_discount_cents: i64,
    pub(crate) allocations: Vec<Allocation>,
    pub(crate) auto_add_gifts: Vec<Gift>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Allocation {
    pub(crate) line_id: String,
    pub(crate) discount_cents: i64,
}

impl Outcome {
    fn declined(reason: &'static str) -> Self {
        Self {
            reason: Some(reason),
            ..Self::default()
        }
    }
}

fn percentage(amount: i64, percent: i64) -> i64 {
    ((i128::from(amount) * i128::from(percent) + 50) / 100) as i64
}

// Largest remainders get the spare pennies. Line IDs break ties independently of cart order.
fn allocate(lines: &[Line], subtotal: i64, discount: i64) -> Outcome {
    allocate_amounts(
        lines
            .iter()
            .map(|line| (line.line_id.as_str(), line.quantity * line.unit_price_cents)),
        subtotal,
        discount,
    )
}

fn allocate_amounts<'a>(
    amounts: impl Iterator<Item = (&'a str, i64)>,
    subtotal: i64,
    discount: i64,
) -> Outcome {
    if discount == 0 {
        return Outcome::declined("no_savings");
    }
    let mut remaining = discount;
    let mut shares = Vec::new();
    for (id, amount) in amounts {
        let numerator = i128::from(amount) * i128::from(discount);
        let cents = (numerator / i128::from(subtotal)) as i64;
        remaining -= cents;
        shares.push((
            std::cmp::Reverse(numerator % i128::from(subtotal)),
            id,
            cents,
        ));
    }
    shares.sort_unstable_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| crate::utf16_cmp(a.1, b.1))
            .then(a.2.cmp(&b.2))
    });
    for (_, _, cents) in shares.iter_mut().take(remaining as usize) {
        *cents += 1;
    }
    shares.sort_unstable_by(|a, b| crate::utf16_cmp(a.1, b.1));
    let allocations = shares
        .into_iter()
        .filter(|(_, _, c)| *c > 0)
        .map(|(_, id, discount_cents)| Allocation {
            line_id: id.to_owned(),
            discount_cents,
        })
        .collect();
    Outcome {
        total_discount_cents: discount,
        allocations,
        ..Outcome::default()
    }
}

fn validate_lines(lines: &[Line]) -> Result<i64, &'static str> {
    lines.iter().try_fold(0i64, |sum, line| {
        if crate::blank(&line.line_id)
            || crate::blank(&line.variant_id)
            || line.quantity < 0
            || line.unit_price_cents < 0
        {
            return Err("invalid_line");
        }
        sum.checked_add(
            line.quantity
                .checked_mul(line.unit_price_cents)
                .ok_or("overflow")?,
        )
        .ok_or("overflow")
    })
}

// Validation bounds the full cart. Eligibility and unit selection only remove units.
fn subtotal(lines: &[Line]) -> i64 {
    lines
        .iter()
        .map(|line| line.quantity * line.unit_price_cents)
        .sum()
}

fn select_cheapest(lines: &mut [Line], mut quantity: i64) {
    lines.sort_by_key(|line| line.unit_price_cents);
    for line in lines {
        line.quantity = line.quantity.min(quantity);
        quantity -= line.quantity;
    }
}

fn bundle(lines: &mut [Line], quantity: i64, price: i64, mut uses: i64) -> Outcome {
    lines.sort_by_key(|line| std::cmp::Reverse(line.unit_price_cents));
    let mut outcome = Outcome::default();
    let mut group = Vec::new();
    let mut needed = quantity;
    let mut amount = 0;
    'cart: for line in lines {
        while line.quantity > 0 && uses > 0 {
            // Batch complete groups within a line, even for billion-unit quantities.
            let repeats = if needed == quantity {
                (line.quantity / quantity).min(uses).max(1)
            } else {
                1
            };
            let take = line.quantity.min(needed);
            let cents = line.unit_price_cents * take;
            group.push((line.line_id.as_str(), cents));
            line.quantity -= take * repeats;
            amount += cents;
            needed -= take;
            if needed > 0 {
                continue;
            }
            if amount <= price {
                // Descending prices rule out savings in all remaining groups.
                if outcome.total_discount_cents == 0 {
                    return Outcome::declined("no_savings");
                }
                break 'cart;
            }
            let mut savings = allocate_amounts(group.drain(..), amount, amount - price);
            outcome.total_discount_cents += savings.total_discount_cents * repeats;
            for allocation in &mut savings.allocations {
                allocation.discount_cents *= repeats;
            }
            outcome.allocations.extend(savings.allocations);
            uses -= repeats;
            needed = quantity;
            amount = 0;
        }
    }
    if outcome.total_discount_cents == 0 {
        return Outcome::declined("threshold_not_met");
    }
    outcome
        .allocations
        .sort_unstable_by(|a, b| crate::utf16_cmp(&a.line_id, &b.line_id));
    outcome.allocations.dedup_by(|a, b| {
        if a.line_id != b.line_id {
            return false;
        }
        b.discount_cents += a.discount_cents;
        true
    });
    outcome
}

impl Reward {
    fn allocate(self, lines: &[Line]) -> Outcome {
        let amount = subtotal(lines);
        let discount = match self {
            Self::Percent(p) => percentage(amount, p),
            Self::Fixed(cents) => cents.min(amount),
            // Unit prices were reduced to per-unit savings before allocation.
            Self::UnitPrice(_) => amount,
        };
        allocate(lines, amount, discount)
    }
}

impl Offer {
    fn validate(&mut self) -> Result<(), &'static str> {
        match self {
            Self::FreeShipping { threshold_cents } => {
                if *threshold_cents < 0 {
                    return Err("invalid_threshold");
                }
            }
            Self::FreeGwp {
                gift,
                threshold_cents,
            } => {
                if gift.quantity <= 0 || crate::blank(&gift.variant_id) || *threshold_cents < 0 {
                    return Err("invalid_gift");
                }
            }
            Self::Bxgy {
                buy_quantity,
                get_quantity,
                percent_off,
                max_uses_per_order,
                ..
            } => {
                if max_uses_per_order.is_some_and(|cap| cap < 0)
                    || *buy_quantity <= 0
                    || *get_quantity <= 0
                    || !(0..=100).contains(percent_off)
                {
                    return Err("invalid_bxgy");
                }
            }
            Self::Bundle {
                quantity,
                fixed_price_cents,
                max_uses_per_order,
                ..
            } => {
                if max_uses_per_order.is_some_and(|cap| cap < 0)
                    || *quantity <= 0
                    || *fixed_price_cents < 0
                {
                    return Err("invalid_bundle");
                }
            }
            Self::QuantityBreak {
                tiers,
                max_uses_per_order,
                ..
            } => {
                if tiers.is_empty() || max_uses_per_order.is_some_and(|cap| cap < 0) {
                    return Err("invalid_tiers");
                }
                let mut previous = 1;
                for tier in tiers {
                    let minimum = tier.min_quantity.ok_or("invalid_tiers")?;
                    if minimum <= previous || tier.threshold_cents.is_some() {
                        return Err("invalid_tiers");
                    }
                    tier.reward(true)?;
                    previous = minimum;
                }
            }
            Self::TieredSpend { tiers } => {
                tiers.sort_unstable_by_key(|t| t.threshold_cents);
                if tiers.is_empty() {
                    return Err("invalid_tiers");
                }
                let mut previous = -1;
                for tier in tiers {
                    let minimum = tier.threshold_cents.ok_or("invalid_tiers")?;
                    if minimum <= previous || tier.min_quantity.is_some() {
                        return Err("invalid_tiers");
                    }
                    tier.reward(false)?;
                    previous = minimum;
                }
            }
        }
        Ok(())
    }
}

pub(crate) fn evaluate(Request { cart, mut discount }: Request) -> Result<Outcome, &'static str> {
    let mut lines = cart.lines;
    let mut offer = discount.take_offer()?;
    offer.validate()?;
    validate_lines(&lines)?;
    if crate::blank(&cart.currency_code) || crate::blank(&discount.currency_code) {
        return Err("invalid_currency");
    }
    if !cart
        .currency_code
        .eq_ignore_ascii_case(&discount.currency_code)
    {
        return Ok(Outcome::declined("currency_mismatch"));
    }
    lines.sort_unstable_by(|a, b| crate::utf16_cmp(&a.line_id, &b.line_id));
    if lines
        .windows(2)
        .any(|pair| pair[0].line_id == pair[1].line_id)
    {
        return Err("duplicate_line_id");
    }
    lines.retain(|line| line.quantity > 0);
    let shipping = matches!(offer, Offer::FreeShipping { .. });
    let mut gift_excluded_by_tag = false;
    if !lines.is_empty() {
        let legacy_only =
            discount.excluded_tags.is_empty() && discount.excluded_variant_ids.is_empty();
        discount.excluded_tags.extend(discount.excluded_tag);
        if let Offer::FreeGwp { gift, .. } = &offer {
            gift_excluded_by_tag = lines.iter().any(|line| {
                line.variant_id == gift.variant_id
                    && line
                        .tags
                        .iter()
                        .any(|tag| discount.excluded_tags.contains(tag))
            });
        }
        lines.retain(|line| {
            !discount.excluded_variant_ids.contains(&line.variant_id)
                && !line
                    .tags
                    .iter()
                    .any(|tag| discount.excluded_tags.contains(tag))
        });
        if lines.is_empty() {
            return Ok(Outcome::declined(if legacy_only && !shipping {
                "excluded_by_tag"
            } else {
                "no_eligible_lines"
            }));
        }
    }
    let mut gifts = Vec::new();
    if let Offer::FreeGwp { gift, .. } = &offer {
        if discount.excluded_variant_ids.contains(&gift.variant_id) {
            return Ok(Outcome::declined("no_eligible_lines"));
        }
        gifts = lines
            .extract_if(.., |line| line.variant_id == gift.variant_id)
            .collect();
        if gift_excluded_by_tag && gifts.is_empty() {
            return Ok(Outcome::declined("no_eligible_lines"));
        }
    }
    if let Some(tag) = discount.required_tag {
        lines.retain(|line| line.tags.contains(&tag));
        if lines.is_empty() && !shipping {
            return Ok(Outcome::declined("required_tag_missing"));
        }
    }
    if let Some(collection) = discount.required_collection_id {
        lines.retain(|line| line.collection_ids.contains(&collection));
        if lines.is_empty() && !shipping {
            return Ok(Outcome::declined("required_collection_missing"));
        }
    }
    lines.iter().try_fold(0i64, |sum, line| {
        sum.checked_add(line.quantity).ok_or("overflow")
    })?;
    match offer {
        Offer::FreeShipping { threshold_cents } => {
            if lines.is_empty() {
                return Ok(Outcome::declined("no_eligible_lines"));
            }
            if subtotal(&lines) < threshold_cents {
                return Ok(Outcome::declined("below_threshold"));
            }
            Ok(Outcome {
                free_shipping_unlocked: true,
                ..Outcome::default()
            })
        }
        Offer::FreeGwp {
            threshold_cents,
            mut gift,
        } => {
            if lines.is_empty() || subtotal(&lines) < threshold_cents {
                return Ok(Outcome::declined("threshold_not_met"));
            }
            select_cheapest(&mut gifts, gift.quantity);
            let mut outcome = Outcome::default();
            for line in gifts {
                gift.quantity -= line.quantity;
                let discount_cents = line.quantity * line.unit_price_cents;
                if discount_cents > 0 {
                    outcome.total_discount_cents += discount_cents;
                    outcome.allocations.push(Allocation {
                        line_id: line.line_id,
                        discount_cents,
                    });
                }
            }
            if gift.quantity > 0 {
                outcome.auto_add_gifts.push(gift);
            } else if outcome.total_discount_cents == 0 {
                return Ok(Outcome::declined("no_savings"));
            }
            outcome
                .allocations
                .sort_unstable_by(|a, b| crate::utf16_cmp(&a.line_id, &b.line_id));
            Ok(outcome)
        }
        Offer::Bxgy {
            buy_quantity,
            get_quantity,
            percent_off,
            buy_filter,
            get_filter,
            max_uses_per_order,
        } => {
            let mut buys = 0;
            let mut gets = 0;
            let mut shared = 0;
            lines.retain(|line| {
                let buy = buy_filter.matches(line);
                let get = get_filter.matches(line);
                if buy {
                    buys += line.quantity;
                }
                if get {
                    gets += line.quantity;
                }
                if buy && get {
                    shared += line.quantity;
                }
                get
            });
            let available = buys - shared + gets;
            let groups = (available / buy_quantity.checked_add(get_quantity).ok_or("overflow")?)
                .min(buys / buy_quantity)
                .min(gets / get_quantity)
                .min(max_uses_per_order.unwrap_or(i64::MAX));
            if groups == 0 {
                return Ok(Outcome::declined("threshold_not_met"));
            }
            // Use buy-only units first, then reserve the most expensive shared units.
            let mut spare_buys = buys - groups * buy_quantity;
            lines.sort_by_key(|line| line.unit_price_cents);
            let mut remaining = groups * get_quantity;
            for line in &mut lines {
                line.quantity = line.quantity.min(remaining);
                if buy_filter.matches(line) {
                    line.quantity = line.quantity.min(spare_buys);
                    spare_buys -= line.quantity;
                }
                remaining -= line.quantity;
            }
            let amount = subtotal(&lines);
            Ok(allocate(&lines, amount, percentage(amount, percent_off)))
        }
        Offer::Bundle {
            quantity,
            fixed_price_cents,
            buy_filter,
            get_filter,
            max_uses_per_order,
        } => {
            lines.retain(|line| buy_filter.matches(line) && get_filter.matches(line));
            Ok(bundle(
                &mut lines,
                quantity,
                fixed_price_cents,
                max_uses_per_order.unwrap_or(i64::MAX),
            ))
        }
        Offer::QuantityBreak {
            scope,
            tiers,
            product_ids,
            max_uses_per_order,
        } => {
            lines.retain(|line| {
                scope.key(line).is_some()
                    && product_ids.as_ref().is_none_or(|ids| {
                        line.product_id.as_ref().is_some_and(|id| ids.contains(id))
                    })
            });
            lines.sort_unstable_by(|a, b| {
                crate::utf16_cmp(scope.key(a).unwrap(), scope.key(b).unwrap())
                    .then_with(|| crate::utf16_cmp(&a.line_id, &b.line_id))
            });
            let mut remaining = max_uses_per_order.unwrap_or(i64::MAX);
            let mut out = Outcome::default();
            let mut reason = "threshold_not_met";
            for bucket in lines.chunk_by_mut(|a, b| scope.key(a) == scope.key(b)) {
                if remaining == 0 {
                    break;
                }
                let quantity = bucket
                    .iter()
                    .fold(0i64, |sum, l| sum.saturating_add(l.quantity));
                let Some(tier) = tiers.iter().rfind(|t| t.min_quantity <= Some(quantity)) else {
                    continue;
                };
                reason = "no_savings";
                let reward = tier.reward(true)?;
                let saved_remaining = remaining;
                // Qualification uses the whole bucket. A fixed reward consumes one use,
                // while percentage and target prices consume one use per discounted unit.
                if matches!(reward, Reward::Fixed(_)) {
                    if subtotal(bucket) == 0 {
                        continue;
                    }
                    remaining -= 1;
                } else {
                    for line in bucket.iter_mut() {
                        if let Reward::UnitPrice(price) = reward {
                            line.unit_price_cents = (line.unit_price_cents - price).max(0);
                        }
                        if line.unit_price_cents > 0 {
                            line.quantity = line.quantity.min(remaining);
                            remaining -= line.quantity;
                        }
                    }
                }
                let savings = reward.allocate(bucket);
                if savings.total_discount_cents == 0 {
                    remaining = saved_remaining;
                    continue;
                }
                out.total_discount_cents += savings.total_discount_cents;
                out.allocations.extend(savings.allocations);
            }
            if out.allocations.is_empty() {
                return Ok(Outcome::declined(reason));
            }
            out.allocations
                .sort_unstable_by(|a, b| crate::utf16_cmp(&a.line_id, &b.line_id));
            Ok(out)
        }
        Offer::TieredSpend { tiers } => {
            let amount = subtotal(&lines);
            let Some(tier) = tiers.iter().rfind(|t| t.threshold_cents <= Some(amount)) else {
                return Ok(Outcome::declined("threshold_not_met"));
            };
            Ok(tier.reward(false)?.allocate(&lines))
        }
    }
}

pub fn evaluate_discounts<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    let request =
        Request::deserialize(input).map_err(|e| crate::input_error(e, "invalid_discount_input"))?;
    serde_json::to_value(evaluate(request)?).map_err(|_| "invalid_discount_result".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(id: &str, price: i64, quantity: i64) -> Value {
        json!({"lineId": id, "variantId": id, "unitPriceCents": price, "quantity": quantity})
    }

    fn apply(lines: Vec<Value>, mut discount: Value) -> Result<Value, String> {
        discount["currencyCode"] = json!("USD");
        evaluate_discounts(
            json!({"cart":{"currencyCode":"USD","lines":lines}, "discount":discount}),
        )
    }

    #[test]
    fn identifier_blankness_follows_ecmascript_trim() {
        let rule = json!({"type":"tiered_spend","tiers":[{"thresholdCents":1000,"percentOff":10}]});
        // U+0085 is not ECMAScript whitespace, so it is a usable identifier.
        let ok = apply(vec![line("\u{85}", 1000, 3)], rule.clone()).unwrap();
        assert_eq!(ok["totalDiscountCents"], json!(300));
        let gift = json!({"type":"free_gwp","thresholdCents":1,"gift":{"variantId":"\u{85}","quantity":1}});
        assert!(apply(vec![line("a", 1000, 1)], gift).is_ok());
        // U+FEFF is ECMAScript whitespace, so it is blank.
        assert!(apply(vec![line("\u{feff}", 1000, 3)], rule.clone()).is_err());
        let gift = json!({"type":"free_gwp","thresholdCents":1,"gift":{"variantId":"\u{feff}","quantity":1}});
        assert!(apply(vec![line("a", 1000, 1)], gift).is_err());
    }

    #[test]
    fn excluded_lines_neither_fund_nor_receive_rewards() {
        let mut card = line("card", 500, 2);
        card["tags"] = json!(["other", "gift-card"]);
        let mut protection = line("protection", 1, 3);
        protection["tags"] = json!(["insurance"]);
        let mut legacy = line("legacy", 10, 2);
        legacy["tags"] = json!(["skip"]);
        let extras = [line("wrap", 2, 3), card, protection, legacy];
        for mut rule in [
            json!({"type":"quantity_break","scope":"mix_and_match","tiers":[
                {"minQuantity":2,"percentOff":25},
                {"minQuantity":3,"fixedUnitPriceCents":0}
            ]}),
            json!({"type":"tiered_spend","tiers":[
                {"thresholdCents":100,"percentOff":25},
                {"thresholdCents":200,"fixedCentsOff":50},
                {"thresholdCents":201,"percentOff":100}
            ]}),
            json!({"type":"free_gwp","thresholdCents":200,"gift":{"variantId":"gift","quantity":1}}),
            json!({"type":"bxgy","buyQuantity":1,"getQuantity":1,"percentOff":100}),
            json!({"type":"bundle","quantity":2,"fixedPriceCents":75}),
            json!({"type":"free_shipping","thresholdCents":200}),
        ] {
            rule["excludedTag"] = json!("skip");
            rule["excludedTags"] = json!(["insurance", "gift-card"]);
            rule["excludedVariantIds"] = json!(["wrap"]);
            for quantity in [1, 2] {
                let mut lines = vec![line("purchase", 100, quantity)];
                let expected = apply(lines.clone(), rule.clone()).unwrap();
                lines.extend(extras.clone());
                assert_eq!(apply(lines, rule.clone()).unwrap(), expected, "{rule}");
            }
        }
        let gift = json!({"type":"free_gwp","thresholdCents":1,
            "gift":{"variantId":"wrap","quantity":1}, "excludedVariantIds":["wrap"]});
        let out = apply(vec![line("purchase", 100, 1), line("wrap", 2, 1)], gift).unwrap();
        assert_eq!(out["allocations"], json!([]));
        assert_eq!(out["autoAddGifts"], json!([]));
    }

    #[test]
    fn quantity_breaks_qualify_before_the_use_cap_and_round_once_per_bucket() {
        let mut rule = json!({"type":"quantity_break","tiers":[
            {"minQuantity":2,"percentOff":50},
            {"minQuantity":4,"fixedUnitPriceCents":40}
        ]});
        let mut a = line("a", 101, 1);
        let mut b = line("b", 101, 1);
        a["productId"] = json!("p");
        b["productId"] = json!("p");
        let lines = vec![b.clone(), a.clone()];
        assert_eq!(
            apply(lines.clone(), rule.clone()).unwrap()["reason"],
            "threshold_not_met"
        );
        rule["scope"] = json!("per_product");
        assert_eq!(
            apply(lines, rule.clone()).unwrap()["allocations"],
            json!([{"lineId":"a","discountCents":51},{"lineId":"b","discountCents":50}])
        );
        b["quantity"] = json!(3);
        b["unitPriceCents"] = json!(50);
        rule["maxUsesPerOrder"] = json!(2);
        assert_eq!(
            apply(vec![b, a], rule).unwrap()["allocations"],
            json!([{"lineId":"a","discountCents":61},{"lineId":"b","discountCents":10}])
        );
    }

    #[test]
    fn quantity_breaks_validate_even_without_a_cart() {
        for tiers in [
            json!([]),
            json!([{"minQuantity":1,"percentOff":10}]),
            json!([{"minQuantity":2,"percentOff":0}]),
            json!([{"minQuantity":2,"percentOff":101}]),
            json!([{"minQuantity":2,"fixedCentsOff":0}]),
            json!([{"minQuantity":2,"fixedUnitPriceCents":-1}]),
            json!([{"minQuantity":2,"percentOff":10,"fixedCentsOff":1}]),
            json!([{"minQuantity":2,"fixedCentsOff":1},{"minQuantity":2,"percentOff":10}]),
            json!([{"minQuantity":3,"fixedCentsOff":1},{"minQuantity":2,"percentOff":10}]),
        ] {
            assert!(apply(vec![], json!({"type":"quantity_break","tiers":tiers})).is_err());
        }
    }

    #[test]
    fn shipping_uses_eligible_subtotal_and_never_allocates() {
        let rule =
            json!({"type":"free_shipping","thresholdCents":100,"excludedVariantIds":["wrap"]});
        let unlocked = apply(vec![line("a", 50, 2)], rule.clone()).unwrap();
        assert_eq!(
            unlocked,
            json!({"freeShippingUnlocked":true,
            "totalDiscountCents":0,"allocations":[],"autoAddGifts":[]})
        );
        for (lines, reason) in [
            (
                vec![line("a", 99, 1), line("wrap", 1, 1)],
                "below_threshold",
            ),
            (vec![line("wrap", 100, 1)], "no_eligible_lines"),
            (vec![], "no_eligible_lines"),
        ] {
            let out = apply(lines, rule.clone()).unwrap();
            assert_eq!(out["freeShippingUnlocked"], false);
            assert_eq!(out["reason"], reason);
        }
        let out = evaluate_discounts(json!({
            "cart":{"currencyCode":"CAD","lines":[line("a",100,1)]},
            "discount":{"type":"free_shipping","currencyCode":"USD","thresholdCents":100}
        }))
        .unwrap();
        assert_eq!(out["reason"], "currency_mismatch");
        assert_eq!(out["freeShippingUnlocked"], false);
    }

    #[test]
    fn shipping_rejects_invalid_money_and_overflow() {
        let rule = json!({"type":"free_shipping","thresholdCents":i64::MAX});
        assert_eq!(
            apply(vec![line("a", i64::MAX, 1)], rule.clone()).unwrap()["freeShippingUnlocked"],
            true
        );
        for (lines, error) in [
            (vec![line("a", -1, 1)], "invalid_line"),
            (vec![line("a", i64::MAX, 2)], "overflow"),
            (vec![line("a", i64::MAX, 1), line("b", 1, 1)], "overflow"),
        ] {
            assert_eq!(apply(lines, rule.clone()).unwrap_err(), error);
        }
        assert_eq!(
            apply(vec![], json!({"type":"free_shipping","thresholdCents":-1})).unwrap_err(),
            "invalid_threshold"
        );
    }

    #[test]
    fn highest_tier_and_largest_remainder_with_stable_line_ties() {
        let discount = json!({"type":"tiered_spend", "tiers":[
            {"thresholdCents":12000,"fixedCentsOff":2},
            {"thresholdCents":7500,"percentOff":10}
        ]});
        let mut lines = vec![line("c", 4001, 1), line("b", 4000, 1), line("a", 4000, 1)];
        let result = apply(lines.clone(), discount.clone()).unwrap();
        assert_eq!(
            result,
            json!({"totalDiscountCents":2,"allocations":[
                {"lineId":"a","discountCents":1},{"lineId":"c","discountCents":1}
            ],"autoAddGifts":[],"freeShippingUnlocked":false})
        );
        lines.reverse();
        assert_eq!(apply(lines, discount.clone()).unwrap(), result);
        assert_eq!(
            apply(vec![line("a", 7505, 1)], discount.clone()).unwrap()["totalDiscountCents"],
            751
        );
        assert_eq!(
            apply(vec![line("a", 7499, 1)], discount).unwrap()["reason"],
            "threshold_not_met"
        );
    }

    #[test]
    fn repeat_bxgy_on_cheapest_eligible_units_only() {
        let rule = json!({"type":"bxgy","buyQuantity":2,"getQuantity":1,"percentOff":50,"requiredTag":"book"});
        let mut a = line("a", 401, 5);
        let mut b = line("b", 300, 1);
        a["tags"] = json!(["book"]);
        b["tags"] = json!(["book"]);
        let out = apply(vec![a, b, line("c", 100, 3)], rule).unwrap();
        assert_eq!(out["totalDiscountCents"], 351);
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"a","discountCents":201},{"lineId":"b","discountCents":150}])
        );
    }

    #[test]
    fn bundle_uses_only_complete_groups_without_expanding_quantities() {
        let rule = json!({"type":"bundle","quantity":2,"fixedPriceCents":500});
        let out = apply(vec![line("c", 301, 4), line("d", 400, 1)], rule.clone()).unwrap();
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"c","discountCents":188},{"lineId":"d","discountCents":115}])
        );
        let out = apply(vec![line("d", 400, 10_000_000_000)], rule).unwrap();
        assert_eq!(out["totalDiscountCents"], 1_500_000_000_000i64);
    }

    #[test]
    fn only_profitable_bundles_receive_savings() {
        let rule = json!({"type":"bundle","quantity":2,"fixedPriceCents":4000});
        for cheap in 0..=2 {
            let out = apply(
                vec![line("a", 1000, cheap), line("b", 5000, 2)],
                rule.clone(),
            )
            .unwrap();
            assert_eq!(out["totalDiscountCents"], 6000);
            assert_eq!(
                out["allocations"],
                json!([{"lineId":"b","discountCents":6000}])
            );
        }
        let out = apply(vec![line("a", 1000, 2), line("b", 5000, 1)], rule.clone()).unwrap();
        assert_eq!(out["totalDiscountCents"], 2000);
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"a","discountCents":333},{"lineId":"b","discountCents":1667}])
        );
        let out = apply(vec![line("a", 2000, 2)], rule).unwrap();
        assert_eq!(out["reason"], "no_savings");
    }

    #[test]
    fn each_bundle_rounds_independently_then_merges_shared_lines() {
        let rule = json!({"type":"bundle","quantity":2,"fixedPriceCents":4000});
        let lines = vec![
            line("a", 5000, 1),
            line("b", 3000, 2),
            line("c", 1100, 1),
            line("d", 1000, 2),
        ];
        let out = apply(lines, rule).unwrap();
        assert_eq!(out["totalDiscountCents"], 4100);
        assert_eq!(
            out["allocations"],
            json!([
                {"lineId":"a","discountCents":2500},
                {"lineId":"b","discountCents":1573},
                {"lineId":"c","discountCents":27}
            ])
        );
    }

    #[test]
    fn bundle_filters_and_cap_limit_the_participating_units() {
        let rule = json!({"type":"bundle","quantity":2,"fixedPriceCents":100,"maxUsesPerOrder":1,
            "buyFilter":{"requiredTag":"book"},"getFilter":{"productIds":["p"]}});
        let mut a = line("a", 200, 6);
        a["tags"] = json!(["book"]);
        a["productId"] = json!("p");
        let mut b = line("b", 500, 2);
        b["tags"] = json!(["book"]);
        let mut c = line("c", 600, 2);
        c["productId"] = json!("p");
        let out = apply(vec![a, b, c], rule).unwrap();
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"a","discountCents":300}])
        );
    }

    #[test]
    fn bxgy_reserves_buy_units_and_discounts_cheapest_feasible_gets() {
        let mut rule = json!({"type":"bxgy","buyQuantity":1,"getQuantity":1,"percentOff":100,
           "buyFilter":{"requiredTag":"book"},"getFilter":{"requiredCollectionId":"sale"}});
        let mut both = line("both", 10, 2);
        both["tags"] = json!(["book"]);
        both["collectionIds"] = json!(["sale"]);
        let mut get = line("get", 50, 2);
        get["collectionIds"] = json!(["sale"]);
        let cart = vec![both, get, line("other", 1, 5)];
        let out = apply(cart.clone(), rule.clone()).unwrap();
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"get","discountCents":100}])
        );
        rule["maxUsesPerOrder"] = json!(1);
        let out = apply(cart.clone(), rule.clone()).unwrap();
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"both","discountCents":10}])
        );
        rule["maxUsesPerOrder"] = json!(-1);
        assert!(apply(cart, rule).is_err());
    }

    #[test]
    fn currencies_must_be_non_blank_and_ignore_ascii_case() {
        for (currency, code) in [("USD", "usd"), (" ", " "), ("USD", ""), ("", "USD")] {
            let result = evaluate_discounts(
                json!({"cart":{"currencyCode":currency,"lines":[line("a",200,2)]},
                "discount":{"type":"bundle","quantity":2,"fixedPriceCents":100,"currencyCode":code}}),
            );
            if code == "usd" {
                assert_eq!(result.unwrap()["totalDiscountCents"], 300);
            } else {
                assert!(result.is_err());
            }
        }
    }

    #[test]
    fn gifts_require_a_purchase_and_respect_exclusions_and_line_order() {
        let rule = json!({"type":"free_gwp","thresholdCents":0,"excludedTag":"skip","gift":{"variantId":"gift","quantity":2}});
        let empty = apply(vec![], rule.clone()).unwrap();
        assert_eq!(empty["reason"], "threshold_not_met");
        assert_eq!(empty["autoAddGifts"], json!([]));
        let paid = line("paid", 1, 1);
        let free = apply(vec![paid.clone(), line("gift", 0, 2)], rule.clone()).unwrap();
        assert_eq!(free["reason"], "no_savings");
        assert_eq!(free["autoAddGifts"], json!([]));
        let mut a = line("a", 20, 1);
        a["variantId"] = json!("gift");
        let mut skipped = line("z", 1, 1);
        skipped["variantId"] = json!("gift");
        skipped["tags"] = json!(["skip"]);
        let out = apply(vec![paid, a, skipped, line("gift", 10, 1)], rule).unwrap();
        assert_eq!(
            out["allocations"],
            json!([{"lineId":"a","discountCents":20},{"lineId":"gift","discountCents":10}])
        );
    }

    #[test]
    fn currency_tag_and_collection_filtering() {
        let mut discount = json!({"type":"bundle","quantity":2,"fixedPriceCents":80,"excludedTag":"clearance","requiredCollectionId":"spring"});
        let mut a = line("a", 100, 2);
        assert_eq!(
            apply(vec![a.clone()], discount.clone()).unwrap()["reason"],
            "required_collection_missing"
        );
        let empty = apply(
            vec![],
            json!({"type":"bundle","quantity":2,"fixedPriceCents":80,"excludedTag":"clearance"}),
        )
        .unwrap();
        assert_eq!(empty["reason"], "threshold_not_met");
        a["collectionIds"] = json!(["spring"]);
        a["tags"] = json!(["clearance"]);
        assert_eq!(
            apply(vec![a], discount.clone()).unwrap()["reason"],
            "excluded_by_tag"
        );
        discount["currencyCode"] = json!("EUR");
        let out = evaluate_discounts(
            json!({"cart":{"currencyCode":"USD","lines":[]},"discount":discount}),
        )
        .unwrap();
        assert_eq!(out["reason"], "currency_mismatch");
    }

    #[test]
    fn gift_never_funds_itself_and_only_missing_units_are_requested() {
        let rule = json!({"type":"free_gwp","thresholdCents":300,"requiredTag":"book",
            "gift":{"variantId":"gift","quantity":2,"customAttributes":[{"key":"gift","value":"yes"}]}});
        let mut a = line("a", 299, 1);
        a["tags"] = json!(["book"]);
        let mut gift = line("gift", 200, 1);
        gift["tags"] = json!(["book"]);
        assert_eq!(
            apply(vec![a.clone(), gift.clone()], rule.clone()).unwrap()["reason"],
            "threshold_not_met"
        );
        a["quantity"] = json!(2);
        let absent = apply(vec![a.clone()], rule.clone()).unwrap();
        assert_eq!(absent["autoAddGifts"], json!([rule["gift"]]));
        assert_eq!(absent["totalDiscountCents"], 0);
        gift["tags"] = json!([]);
        let partial = apply(vec![a.clone(), gift.clone()], rule.clone()).unwrap();
        assert_eq!(partial["autoAddGifts"][0]["quantity"], 1);
        assert_eq!(
            partial["allocations"],
            json!([{"lineId":"gift","discountCents":200}])
        );
        gift["quantity"] = json!(3);
        let done = apply(vec![gift, a], rule).unwrap();
        assert_eq!(done["autoAddGifts"], json!([]));
        assert_eq!(done["totalDiscountCents"], 400);
    }

    #[test]
    fn invalid_money_quantities_and_ambiguous_rules_fail_closed() {
        let rule = json!({"type":"bundle","quantity":2,"fixedPriceCents":1});
        for bad in [
            line("a", -1, 1),
            line("a", 1, -1),
            line("a", i64::MAX, 2),
            line("", 1, 1),
        ] {
            assert!(apply(vec![bad], rule.clone()).is_err());
        }
        let a = line("a", 1, 1);
        assert!(apply(vec![a.clone(), a.clone()], rule).is_err());
        for bad in [
            json!({"type":"bundle","quantity":0,"fixedPriceCents":1}),
            json!({"type":"bundle","quantity":-1,"fixedPriceCents":1,"requiredTag":"missing"}),
            json!({"type":"bxgy","buyQuantity":1,"getQuantity":1,"percentOff":110}),
            json!({"type":"free_gwp","thresholdCents":0,"gift":{"variantId":"b","quantity":-1}}),
            json!({"type":"tiered_spend","tiers":[{"thresholdCents":0,"fixedCentsOff":1,"percentOff":1}]}),
        ] {
            assert!(apply(vec![a.clone()], bad).is_err());
        }
    }

    #[test]
    fn every_cent_reconciles_and_each_line_is_capped() {
        for a in 0..13 {
            for b in 0..13 {
                for percent in [0, 1, 15, 50, 75, 99, 100] {
                    let discount = json!({"type":"tiered_spend","tiers":[{"thresholdCents":0,"percentOff":percent}]});
                    let out = apply(vec![line("a", a, 1), line("b", b, 2)], discount).unwrap();
                    let mut sum = 0;
                    for allocation in out["allocations"].as_array().unwrap() {
                        let amount = allocation["discountCents"].as_i64().unwrap();
                        assert!(
                            amount > 0
                                && amount
                                    <= if allocation["lineId"] == "a" {
                                        a
                                    } else {
                                        2 * b
                                    }
                        );
                        sum += amount;
                    }
                    assert_eq!(out["totalDiscountCents"], sum);
                    assert_eq!(
                        sum,
                        ((a + 2 * b) as f64 * percent as f64 / 100.0).round() as i64
                    );
                }
            }
        }
    }
}
