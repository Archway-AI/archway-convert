use crate::{blank, utf16_cmp};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
struct Request {
    ruleset: Ruleset,
    context: Context,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ruleset {
    id: String,
    enabled: bool,
    max_results: Option<f64>,
    rules: Vec<Rule>,
    fallback_action: Option<Action>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    id: String,
    #[serde(default)]
    priority: f64,
    #[serde(default)]
    stop_on_match: bool,
    r#match: Mode,
    conditions: Vec<Condition>,
    action: Action,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    #[serde(default)]
    metadata: HashMap<String, String>,
    now_iso: Option<String>,
    #[serde(default)]
    cart_attributes: Vec<Attribute>,
    #[serde(default)]
    applied_discount_codes: Vec<String>,
    cart: Cart,
    #[serde(default)]
    customer: Customer,
    #[serde(default)]
    utm: HashMap<String, String>,
    country_code: Option<String>,
    #[serde(default)]
    catalog: Vec<Item>,
    #[serde(default)]
    copurchase_edges: Vec<Edge>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cart {
    lines: Vec<Line>,
    subtotal_cents: f64,
    currency_code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    variant_id: String,
    product_id: String,
    quantity: u64,
    unit_price_cents: u64,
    sku: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    collection_ids: Vec<String>,
    #[serde(default)]
    attributes: Vec<Attribute>,
    #[serde(default)]
    metafields: Vec<ProductMetafield>,
    inventory_quantity: Option<f64>,
}

#[derive(Deserialize)]
struct ProductMetafield {
    namespace: String,
    key: String,
    value: String,
    #[serde(rename = "type")]
    _kind: Option<String>,
}

#[derive(Deserialize)]
struct Attribute {
    key: String,
    value: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Customer {
    total_spent_cents: Option<u64>,
    tags: Vec<String>,
    order_count: f64,
    is_subscriber: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Mode {
    All,
    Any,
    Not,
}

/// Kleene three-valued truth. `Unknown` means the context cannot decide a condition (a missing
/// countryCode); groups propagate it so `not` never turns it into a match, and rule boundaries
/// resolve it to `false` (fail closed).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Truth {
    True,
    False,
    Unknown,
}

impl From<bool> for Truth {
    fn from(value: bool) -> Self {
        if value { Self::True } else { Self::False }
    }
}

impl Mode {
    /// Kleene AND/OR/NOR, short-circuiting only on a known deciding value.
    fn combine<T>(&self, values: &[T], test: impl Fn(&T) -> Truth) -> Truth {
        let decisive = if matches!(self, Self::All) {
            Truth::False
        } else {
            Truth::True
        };
        let mut unknown = false;
        for value in values {
            match test(value) {
                truth if truth == decisive => return matches!(self, Self::Any).into(),
                Truth::Unknown => unknown = true,
                _ => {}
            }
        }
        if unknown {
            Truth::Unknown
        } else {
            (!matches!(self, Self::Any)).into()
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SetOp {
    Any,
    All,
    None,
}

impl SetOp {
    fn matches(&self, needles: &[String], contains: impl Fn(&String) -> bool) -> bool {
        match self {
            Self::All => !needles.is_empty() && needles.iter().all(contains),
            Self::Any => needles.iter().any(contains),
            Self::None => !needles.iter().any(contains),
        }
    }
}

#[derive(Deserialize)]
struct StringTest {
    operator: String,
    value: Option<String>,
    #[serde(default)]
    values: Vec<String>,
}

impl StringTest {
    fn matches(&self, actual: Option<&String>) -> bool {
        match self.operator.as_str() {
            "exists" => actual.is_some_and(|v| !v.is_empty()),
            "not_exists" => actual.is_none_or(String::is_empty),
            "equals" => actual.is_some() && actual == self.value.as_ref(),
            "not_equals" => self.value.is_some() && actual != self.value.as_ref(),
            "contains" => actual
                .zip(self.value.as_ref())
                .is_some_and(|(s, v)| s.contains(v)),
            "in" => actual.is_some_and(|v| self.values.contains(v)),
            _ => false,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LineScope {
    required_tag: Option<String>,
    required_collection_id: Option<String>,
}

impl LineScope {
    fn matches(&self, line: &Line) -> bool {
        self.required_tag
            .as_ref()
            .is_none_or(|tag| line.tags.contains(tag))
            && self
                .required_collection_id
                .as_ref()
                .is_none_or(|id| line.collection_ids.contains(id))
    }
}

// Compare Gregorian calendar dates and explicitly zoned ISO timestamps at
// nanosecond precision, independently of the host's timezone and clock.
fn instant(s: &str) -> Option<i128> {
    if !s.is_ascii() || s.get(4..5)? != "-" || s.get(7..8)? != "-" {
        return None;
    }
    let digits = |v: &str| {
        v.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| v.parse::<i128>().ok())
            .flatten()
    };
    let year = digits(&s[..4])?;
    let month = usize::try_from(digits(&s[5..7])?).ok()?.checked_sub(1)?;
    let day = digits(s.get(8..10)?)?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let lengths = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=*lengths.get(month)?).contains(&day) {
        return None;
    }
    let days = 365 * year + (year + 3) / 4 - (year + 99) / 100
        + (year + 399) / 400
        + lengths[..month].iter().sum::<i128>()
        + day
        - 1;
    let mut seconds = days * 86400;
    if s.len() == 10 {
        return Some(seconds * 1_000_000_000);
    }
    if s.get(10..11)? != "T" || s.get(16..17)? != ":" {
        return None;
    }
    let hhmm = |value: &str| {
        let h = digits(value.get(..2)?)?;
        let m = digits(value.get(3..5)?)?;
        (value.get(2..3)? == ":" && h < 24 && m < 60).then_some(h * 3600 + m * 60)
    };
    let sec = digits(s.get(17..19)?)?;
    if sec >= 60 {
        return None;
    }
    seconds += hhmm(&s[11..16])? + sec;
    let mut tail = &s[19..];
    let mut nanos = 0;
    if let Some(rest) = tail.strip_prefix('.') {
        let len = rest.bytes().take_while(u8::is_ascii_digit).count();
        if !(1..=9).contains(&len) {
            return None;
        }
        nanos = digits(&rest[..len])? * 10_i128.pow(9 - len as u32);
        tail = &rest[len..];
    }
    match tail.as_bytes() {
        b"Z" => (),
        [sign @ (b'+' | b'-'), _, _, _, _, _] => {
            let offset = hhmm(&tail[1..])?;
            seconds += if *sign == b'+' { -offset } else { offset };
        }
        _ => return None,
    }
    Some(seconds * 1_000_000_000 + nanos)
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Condition {
    DateWindow {
        after_iso: Option<String>,
        before_iso: Option<String>,
    },
    CartAttribute {
        key: String,
        #[serde(flatten)]
        test: StringTest,
    },
    DiscountCode {
        operator: String,
        #[serde(default)]
        codes: Vec<String>,
    },
    CustomerTotalSpent {
        min_cents: Option<f64>,
        max_cents: Option<f64>,
    },
    ScopedCartSubtotal {
        #[serde(flatten)]
        scope: LineScope,
        min_cents: Option<f64>,
        max_cents: Option<f64>,
    },
    ScopedCartQuantity {
        #[serde(flatten)]
        scope: LineScope,
        min: Option<f64>,
        max: Option<f64>,
    },
    CartContainsProduct {
        operator: SetOp,
        product_ids: Vec<String>,
    },
    CartContainsVariant {
        operator: SetOp,
        variant_ids: Vec<String>,
    },
    CartContainsCollection {
        operator: SetOp,
        collection_ids: Vec<String>,
    },
    CartContainsTag {
        operator: SetOp,
        tags: Vec<String>,
    },
    CartContainsSku {
        operator: SetOp,
        skus: Vec<String>,
    },
    CartSubtotal {
        min_cents: Option<f64>,
        max_cents: Option<f64>,
    },
    CartLineCount {
        min: Option<f64>,
        max: Option<f64>,
        mode: Option<String>,
    },
    ProductMetafield {
        namespace: String,
        key: String,
        scope: Option<String>,
        #[serde(flatten)]
        test: StringTest,
    },
    InventoryLevel {
        variant_ids: Option<Vec<String>>,
        min: Option<f64>,
        max: Option<f64>,
        scope: Option<String>,
    },
    LineAttribute {
        key: String,
        scope: Option<String>,
        #[serde(flatten)]
        test: StringTest,
    },
    CustomerTag {
        operator: SetOp,
        tags: Vec<String>,
    },
    CustomerSubscriber {
        is_subscriber: bool,
    },
    CustomerOrderCount {
        min: Option<f64>,
        max: Option<f64>,
    },
    CountryCode {
        operator: String,
        countries: Vec<String>,
    },
    CurrencyCode {
        operator: String,
        currencies: Vec<String>,
    },
    UtmParam {
        param: String,
        #[serde(flatten)]
        test: StringTest,
    },
    Group {
        r#match: Mode,
        conditions: Vec<Condition>,
    },
}

fn in_range<T: PartialOrd>(n: T, min: Option<T>, max: Option<T>) -> bool {
    min.is_none_or(|v| n >= v) && max.is_none_or(|v| n <= v)
}

struct IndexedContext<'a> {
    context: &'a Context,
    product_ids: HashSet<&'a str>,
    variant_ids: HashSet<&'a str>,
    collection_ids: HashSet<&'a str>,
    line_tags: HashSet<&'a str>,
    skus: HashSet<&'a str>,
    customer_tags: HashSet<&'a str>,
    total_quantity: f64,
    country: Option<&'a str>,
    currency: &'a str,
}

impl<'a> IndexedContext<'a> {
    fn new(context: &'a Context) -> Self {
        let lines = &context.cart.lines;
        let mut product_ids = HashSet::with_capacity(lines.len());
        let mut variant_ids = HashSet::with_capacity(lines.len());
        let mut collection_ids = HashSet::new();
        let mut line_tags = HashSet::new();
        let mut skus = HashSet::new();
        let mut total_quantity = 0.0;
        for line in lines {
            product_ids.insert(line.product_id.as_str());
            variant_ids.insert(line.variant_id.as_str());
            total_quantity += line.quantity as f64;
            if let Some(sku) = line.sku.as_deref().filter(|s| !s.is_empty()) {
                skus.insert(sku);
            }
            for col in &line.collection_ids {
                collection_ids.insert(col.as_str());
            }
            for tag in &line.tags {
                line_tags.insert(tag.as_str());
            }
        }
        let customer_tags = context.customer.tags.iter().map(String::as_str).collect();
        Self {
            context,
            product_ids,
            variant_ids,
            collection_ids,
            line_tags,
            skus,
            customer_tags,
            total_quantity,
            country: context.country_code.as_deref().filter(|s| !s.is_empty()),
            currency: context.cart.currency_code.as_str(),
        }
    }
}

fn code_eq(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() {
        a.eq_ignore_ascii_case(b)
    } else {
        a.to_uppercase() == b.to_uppercase()
    }
}

fn code_matches(operator: &str, code: &str, codes: &[String]) -> bool {
    codes.iter().any(|c| code_eq(c, code)) == (operator == "in")
}

fn match_line_scope<T>(items: &[T], scope: Option<&str>, predicate: impl Fn(&T) -> bool) -> bool {
    match scope {
        None | Some("any_line") => items.iter().any(predicate),
        Some("all_lines") => !items.is_empty() && items.iter().all(predicate),
        Some("no_line") => !items.iter().any(predicate),
        Some(_) => false,
    }
}

fn match_inventory_scope<T>(
    items: &[T],
    scope: Option<&str>,
    predicate: impl Fn(&T) -> bool,
) -> bool {
    match scope {
        Some("all_matching") => !items.is_empty() && items.iter().all(predicate),
        _ => items.iter().any(predicate),
    }
}

impl Condition {
    fn truth(&self, index: &IndexedContext<'_>) -> Truth {
        let ctx = index.context;
        let lines = &ctx.cart.lines;
        let known = match self {
            Self::DateWindow {
                after_iso,
                before_iso,
            } => ctx.now_iso.as_deref().and_then(instant).is_some_and(|now| {
                after_iso
                    .as_deref()
                    .is_none_or(|s| instant(s).is_some_and(|a| now > a))
                    && before_iso
                        .as_deref()
                        .is_none_or(|s| instant(s).is_some_and(|b| now < b))
            }),
            Self::CartAttribute { key, test } => test.matches(
                ctx.cart_attributes
                    .iter()
                    .find(|a| &a.key == key)
                    .map(|a| &a.value),
            ),
            Self::DiscountCode { operator, codes } => {
                let applied = &ctx.applied_discount_codes;
                match operator.as_str() {
                    "exists" => !applied.is_empty(),
                    "not_exists" => applied.is_empty(),
                    "in" | "not_in" => {
                        applied
                            .iter()
                            .any(|a| codes.iter().any(|c| c.eq_ignore_ascii_case(a)))
                            == (operator == "in")
                    }
                    _ => false,
                }
            }
            Self::CustomerTotalSpent {
                min_cents,
                max_cents,
            } => ctx.customer.total_spent_cents.is_some_and(|n| {
                in_range(n, min_cents.map(|v| v as u64), max_cents.map(|v| v as u64))
            }),
            Self::ScopedCartSubtotal {
                scope,
                min_cents: min,
                max_cents: max,
            }
            | Self::ScopedCartQuantity { scope, min, max } => {
                let subtotal = matches!(self, Self::ScopedCartSubtotal { .. });
                let total = lines
                    .iter()
                    .filter(|l| scope.matches(l))
                    .map(|l| {
                        let units = u128::from(l.quantity);
                        if subtotal {
                            units * u128::from(l.unit_price_cents)
                        } else {
                            units
                        }
                    })
                    .fold(0u128, u128::saturating_add);
                in_range(total, min.map(|v| v as u128), max.map(|v| v as u128))
            }
            Self::CartContainsProduct {
                operator,
                product_ids,
            } => operator.matches(product_ids, |id| index.product_ids.contains(id.as_str())),
            Self::CartContainsVariant {
                operator,
                variant_ids,
            } => operator.matches(variant_ids, |id| index.variant_ids.contains(id.as_str())),
            Self::CartContainsCollection {
                operator,
                collection_ids,
            } => operator.matches(collection_ids, |id| {
                index.collection_ids.contains(id.as_str())
            }),
            Self::CartContainsTag { operator, tags } => {
                operator.matches(tags, |tag| index.line_tags.contains(tag.as_str()))
            }
            Self::CartContainsSku { operator, skus } => {
                operator.matches(skus, |sku| index.skus.contains(sku.as_str()))
            }
            Self::CartSubtotal {
                min_cents,
                max_cents,
            } => in_range(ctx.cart.subtotal_cents, *min_cents, *max_cents),
            Self::CartLineCount { min, max, mode } => {
                let n = if mode.as_deref() == Some("total_quantity") {
                    index.total_quantity
                } else {
                    lines.len() as f64
                };
                in_range(n, *min, *max)
            }
            Self::LineAttribute { key, scope, test } => {
                let predicate = |line: &Line| {
                    test.matches(
                        line.attributes
                            .iter()
                            .find(|a| &a.key == key)
                            .map(|a| &a.value),
                    )
                };
                match_line_scope(lines, scope.as_deref(), predicate)
            }
            Self::ProductMetafield {
                namespace,
                key,
                scope,
                test,
            } => match_line_scope(lines, scope.as_deref(), |line| {
                test.matches(
                    line.metafields
                        .iter()
                        .find(|m| &m.namespace == namespace && &m.key == key)
                        .map(|m| &m.value),
                )
            }),
            Self::InventoryLevel {
                variant_ids,
                min,
                max,
                scope,
            } => {
                let matches = |qty: Option<f64>| qty.is_some_and(|n| in_range(n, *min, *max));
                if let Some(ids) = variant_ids {
                    match_inventory_scope(ids, scope.as_deref(), |id| {
                        // An existing catalog entry with unknown inventory takes precedence.
                        if let Some(item) = ctx.catalog.iter().find(|item| &item.variant_id == id) {
                            matches(item.inventory_quantity)
                        } else {
                            matches(
                                lines
                                    .iter()
                                    .find(|line| &line.variant_id == id)
                                    .and_then(|line| line.inventory_quantity),
                            )
                        }
                    })
                } else {
                    match_inventory_scope(lines, scope.as_deref(), |line| {
                        matches(line.inventory_quantity)
                    })
                }
            }
            Self::CustomerTag { operator, tags } => {
                operator.matches(tags, |tag| index.customer_tags.contains(tag.as_str()))
            }
            Self::CustomerSubscriber { is_subscriber } => {
                *is_subscriber == ctx.customer.is_subscriber
            }
            Self::CustomerOrderCount { min, max } => in_range(ctx.customer.order_count, *min, *max),
            Self::CountryCode {
                operator,
                countries,
            } => {
                return index.country.map_or(Truth::Unknown, |country| {
                    code_matches(operator, country, countries).into()
                });
            }
            Self::CurrencyCode {
                operator,
                currencies,
            } => code_matches(operator, index.currency, currencies),
            Self::UtmParam { param, test } => test.matches(ctx.utm.get(param)),
            Self::Group {
                r#match,
                conditions,
            } => return r#match.combine(conditions, |c| c.truth(index)),
        };
        known.into()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Action {
    copy_override: Option<CopyOverride>,
    attribute_binding: Option<Value>,
    exclude_in_cart: Option<bool>,
    #[serde(default)]
    custom_attributes: Vec<Value>,
    badge: Option<String>,
    #[serde(flatten)]
    kind: Offer,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Offer {
    NoProducts,
    StaticVariants {
        variant_ids: Vec<String>,
        discount_percent: Option<serde_json::Number>,
    },
    CollectionFilter {
        collection_id: String,
        min_price_cents: Option<f64>,
        max_price_cents: Option<f64>,
        sort_by: Option<String>,
        limit: Option<f64>,
        #[serde(default)]
        include_unavailable: bool,
    },
    MetafieldReferences {
        namespace: String,
        key: String,
        reference_type: Option<String>,
        source: Option<String>,
        limit: Option<f64>,
        #[serde(default)]
        include_unavailable: bool,
    },
    Copurchase {
        source: Option<String>,
        #[serde(default)]
        min_confidence: f64,
        #[serde(default)]
        min_support: f64,
        limit: Option<f64>,
    },
    VariantUpgrade {
        upgrades: Vec<Upgrade>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Upgrade {
    from_variant_id: Option<String>,
    from_product_tag: Option<String>,
    to_variant_id: String,
    price_delta_cents: Option<serde_json::Number>,
    label: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Edge {
    source_product_id: String,
    target_variant_id: String,
    confidence: f64,
    support: f64,
    cooccurrence_count: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    product_id: Option<String>,
    #[serde(default, rename = "metafields")]
    _metafields: Vec<ProductMetafield>,
    inventory_quantity: Option<f64>,
    variant_id: String,
    collection_ids: Vec<String>,
    available: bool,
    price_cents: u64,
    manual_order: Option<f64>,
    bestseller_rank: Option<f64>,
}

impl Item {
    fn order(&self, sort_by: Option<&str>) -> f64 {
        const LAST: f64 = 9007199254740991.0;
        match sort_by {
            Some("manual") => self.manual_order.unwrap_or(LAST),
            _ => self.bestseller_rank.unwrap_or(LAST),
        }
    }
}

fn cmp_f64(a: f64, b: f64) -> std::cmp::Ordering {
    a.partial_cmp(&b).unwrap_or_else(|| a.total_cmp(&b))
}

fn numeric_value(number: &serde_json::Number) -> Value {
    if let Some(value) = number.as_f64()
        && number.is_f64()
        && value.fract() == 0.0
        && value.abs() <= 9_007_199_254_740_991.0
    {
        return json!(value as i64);
    }
    Value::Number(number.clone())
}

fn trim_js(value: &str) -> &str {
    value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CopyOverride {
    heading: Option<String>,
    subheading: Option<String>,
    cta_label: Option<String>,
    badge: Option<String>,
}

fn safe_copy_char(c: &char) -> bool {
    !matches!(*c, '<' | '>') && !crate::unsafe_text_char(*c)
}

fn valid_metadata_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key.bytes().enumerate().all(|(i, c)| {
            c.is_ascii_alphanumeric() || c == b'_' || (i > 0 && matches!(c, b'.' | b'-'))
        })
}

const MAX_COPY_SCALARS: usize = 200;

struct CopyCache<'a> {
    currency: Option<Option<String>>,
    metadata: HashMap<&'a str, Option<String>>,
    item_count: String,
}

impl<'a> CopyCache<'a> {
    fn new(total_quantity: f64) -> Self {
        Self {
            currency: None,
            metadata: HashMap::new(),
            item_count: total_quantity.to_string(),
        }
    }

    fn sanitize_cached(raw: &str) -> Option<String> {
        let mut out = String::new();
        let mut count = 0usize;
        let mut non_blank = false;
        for c in raw.chars().filter(safe_copy_char) {
            if !non_blank && !c.is_whitespace() {
                non_blank = true;
            }
            if count < MAX_COPY_SCALARS {
                out.push(c);
                count += 1;
            } else if non_blank {
                break;
            }
        }
        non_blank.then_some(out)
    }

    fn currency(&mut self, raw: &str) -> Option<&str> {
        self.currency
            .get_or_insert_with(|| Self::sanitize_cached(raw))
            .as_deref()
    }

    fn metadata(&mut self, context: &'a Context, key: &str) -> Option<&str> {
        let (stored_key, raw) = context.metadata.get_key_value(key)?;
        self.metadata
            .entry(stored_key.as_str())
            .or_insert_with(|| Self::sanitize_cached(raw))
            .as_deref()
    }
}

fn append_sanitized(out: &mut String, remaining: &mut usize, value: &str) -> bool {
    for c in value.chars().filter(safe_copy_char).take(*remaining) {
        out.push(c);
        *remaining -= 1;
    }
    *remaining > 0
}

fn append_pre_sanitized(out: &mut String, remaining: &mut usize, value: &str) -> bool {
    for c in value.chars().take(*remaining) {
        out.push(c);
        *remaining -= 1;
    }
    *remaining > 0
}

fn append_resolved_token<'a>(
    out: &mut String,
    remaining: &mut usize,
    literal: &str,
    context: &'a Context,
    cache: &mut CopyCache<'a>,
) -> bool {
    let token = &literal[2..literal.len() - 2];
    let (name, fallback) = token.split_once('|').unwrap_or((token, ""));
    match trim_js(name) {
        "cart.currency" => {
            if let Some(val) = cache.currency(&context.cart.currency_code) {
                append_pre_sanitized(out, remaining, val)
            } else {
                append_sanitized(out, remaining, trim_js(fallback))
            }
        }
        "cart.item_count" => append_pre_sanitized(out, remaining, &cache.item_count),
        name => {
            let Some(key) = name
                .strip_prefix("metadata.")
                .filter(|key| valid_metadata_key(key))
            else {
                return append_sanitized(out, remaining, literal);
            };
            if let Some(val) = cache.metadata(context, key) {
                append_pre_sanitized(out, remaining, val)
            } else {
                append_sanitized(out, remaining, trim_js(fallback))
            }
        }
    }
}

fn interpolate<'a>(mut text: &str, context: &'a Context, cache: &mut CopyCache<'a>) -> String {
    let mut out = String::new();
    let mut remaining = MAX_COPY_SCALARS;
    // Only scan the original template. Substitutions never become tokens,
    // and sanitized values are memoized per key to stay O(|template| + sum(|unique values|)).
    while let Some((prefix, after_open)) = text.split_once("{{")
        && let Some((_, rest)) = after_open.split_once("}}")
    {
        let literal = &text[prefix.len()..text.len() - rest.len()];
        if !append_sanitized(&mut out, &mut remaining, prefix)
            || !append_resolved_token(&mut out, &mut remaining, literal, context, cache)
        {
            return out;
        }
        text = rest;
    }
    append_sanitized(&mut out, &mut remaining, text);
    out
}

impl CopyOverride {
    fn resolve<'a>(&self, index: &IndexedContext<'a>, cache: &mut CopyCache<'a>) -> Option<Value> {
        let mut copy = serde_json::Map::new();
        for (name, template) in [
            ("heading", &self.heading),
            ("subheading", &self.subheading),
            ("ctaLabel", &self.cta_label),
            ("badge", &self.badge),
        ] {
            if let Some(template) = template {
                let resolved = interpolate(template, index.context, cache);
                if !blank(&resolved) {
                    copy.insert(name.into(), Value::String(resolved));
                }
            }
        }
        (!copy.is_empty()).then_some(Value::Object(copy))
    }
}

fn reference_ids(value: &str) -> Vec<String> {
    let value = trim_js(value);
    if value.starts_with('[') {
        serde_json::from_str::<Vec<Value>>(value)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| {
                let id = trim_js(v.as_str()?);
                (!id.is_empty()).then(|| id.to_owned())
            })
            .collect()
    } else if value.is_empty() {
        Vec::new()
    } else {
        vec![value.to_owned()]
    }
}

fn source_lines(lines: &[Line], highest: bool) -> &[Line] {
    if highest {
        lines
            .iter()
            .min_by(|a, b| {
                b.unit_price_cents
                    .cmp(&a.unit_price_cents)
                    .then_with(|| utf16_cmp(&a.product_id, &b.product_id))
            })
            .map_or(&[], std::slice::from_ref)
    } else {
        lines
    }
}

struct Results<'a> {
    context: &'a Context,
    cart_ids: HashSet<&'a str>,
    seen: HashSet<String>,
    candidates: Vec<Value>,
    limit: usize,
}

impl<'a> Results<'a> {
    fn eligible(&self, id: &str, action: &Action) -> bool {
        !self.seen.contains(id)
            && (action.exclude_in_cart == Some(false) || !self.cart_ids.contains(id))
    }

    fn copurchase(
        &self,
        action: &Action,
        highest: bool,
        min_confidence: f64,
        min_support: f64,
    ) -> Vec<(&'a str, f64)> {
        let products: HashSet<_> = source_lines(&self.context.cart.lines, highest)
            .iter()
            .map(|l| &l.product_id)
            .collect();
        let mut best = HashMap::new();
        for edge in &self.context.copurchase_edges {
            let id = edge.target_variant_id.as_str();
            if !products.contains(&edge.source_product_id)
                || edge.confidence < min_confidence
                || edge.support < min_support
                || !self.eligible(id, action)
            {
                continue;
            }
            let score =
                edge.confidence * (1.0 + libm::log1p(edge.cooccurrence_count.max(0.0)) * 0.01);
            best.entry(id)
                .and_modify(|v: &mut f64| *v = v.max(score))
                .or_insert(score);
        }
        let mut pairs: Vec<_> = best.into_iter().collect();
        pairs.sort_by(|(a, x), (b, y)| cmp_f64(*y, *x).then_with(|| utf16_cmp(a, b)));
        pairs
    }

    fn emit(
        &mut self,
        action: &Action,
        source: &str,
        id: &str,
        kind: &str,
        score: f64,
        upgrade: Option<(&Upgrade, &Line)>,
    ) {
        if self.candidates.len() >= self.limit || !self.seen.insert(id.to_owned()) {
            return;
        }
        let mut candidate = json!({"variantId":id, "actionType":kind,"sourceRuleId":source,
                "score":score,"customAttributes":action.custom_attributes});
        if let Some((u, line)) = upgrade {
            candidate["upgradeFromVariantId"] = json!(line.variant_id);
            if let Some(delta) = &u.price_delta_cents {
                candidate["priceDeltaCents"] = numeric_value(delta);
            }
            if let Some(label) = &u.label {
                candidate["badge"] = json!(label);
            }
        } else if let Some(badge) = &action.badge {
            candidate["badge"] = json!(badge);
        }
        if let Offer::StaticVariants {
            discount_percent: Some(percent),
            ..
        } = &action.kind
        {
            candidate["discountPercent"] = numeric_value(percent);
        }
        if let Some(binding) = &action.attribute_binding {
            candidate["attributeBinding"] = binding.clone();
        }
        self.candidates.push(candidate);
    }
    fn execute(
        &mut self,
        action: &'a Action,
        source: &str,
        index: &IndexedContext<'a>,
        cache: &mut CopyCache<'a>,
    ) -> Option<Value> {
        let start = self.candidates.len();
        self.execute_offer(action, source);
        if matches!(action.kind, Offer::NoProducts) {
            return None;
        }
        let copy = action
            .copy_override
            .as_ref()
            .and_then(|c| c.resolve(index, cache))?;
        for candidate in &mut self.candidates[start..] {
            candidate["copyOverride"] = copy.clone();
        }
        Some(copy)
    }

    fn execute_offer(&mut self, action: &'a Action, source: &str) {
        match &action.kind {
            Offer::NoProducts => self.candidates.clear(),
            Offer::StaticVariants { variant_ids, .. } => {
                for (i, id) in variant_ids.iter().enumerate() {
                    if self.eligible(id, action) {
                        self.emit(
                            action,
                            source,
                            id,
                            "static_variants",
                            1.0 / (i + 1) as f64,
                            None,
                        );
                    }
                }
            }
            Offer::CollectionFilter {
                collection_id,
                min_price_cents,
                max_price_cents,
                sort_by,
                limit,
                include_unavailable,
            } => {
                let mut items: Vec<_> = self
                    .context
                    .catalog
                    .iter()
                    .filter(|item| {
                        (*include_unavailable || item.available)
                            && in_range(
                                item.price_cents,
                                min_price_cents.map(|v| v as u64),
                                max_price_cents.map(|v| v as u64),
                            )
                            && item.collection_ids.contains(collection_id)
                            && self.eligible(&item.variant_id, action)
                    })
                    .collect();
                items.sort_by(|a, b| {
                    match sort_by.as_deref() {
                        Some("price_asc") => a.price_cents.cmp(&b.price_cents),
                        Some("price_desc") => b.price_cents.cmp(&a.price_cents),
                        sort => cmp_f64(a.order(sort), b.order(sort)),
                    }
                    .then_with(|| utf16_cmp(&a.variant_id, &b.variant_id))
                });
                for (i, item) in items
                    .iter()
                    .take(limit.unwrap_or(f64::INFINITY) as usize)
                    .enumerate()
                {
                    self.emit(
                        action,
                        source,
                        &item.variant_id,
                        "collection_filter",
                        1.0 / (i + 1) as f64,
                        None,
                    );
                }
            }
            Offer::MetafieldReferences {
                namespace,
                key,
                reference_type,
                source: strategy,
                limit,
                include_unavailable,
            } => {
                let lines = source_lines(
                    &self.context.cart.lines,
                    strategy.as_deref() == Some("highest_value_item"),
                );
                let ids = lines
                    .iter()
                    .flat_map(|l| &l.metafields)
                    .filter(|m| &m.namespace == namespace && &m.key == key)
                    .flat_map(|m| reference_ids(&m.value));
                let catalog = &self.context.catalog;
                let start = self.candidates.len();
                let cap = (limit.unwrap_or(f64::INFINITY) as usize).min(self.limit - start);
                let mut emit = |id: &str| {
                    if self.eligible(id, action) {
                        let rank = self.candidates.len() - start + 1;
                        self.emit(
                            action,
                            source,
                            id,
                            "metafield_references",
                            1.0 / rank as f64,
                            None,
                        );
                    }
                    self.candidates.len() - start == cap
                };
                let mut visited = HashSet::new();
                for id in ids {
                    if !visited.insert(id.clone()) {
                        continue;
                    }
                    if reference_type.as_deref() == Some("product") {
                        let mut items: Vec<_> = catalog
                            .iter()
                            .filter(|item| {
                                item.product_id.as_ref() == Some(&id)
                                    && (*include_unavailable || item.available)
                            })
                            .collect();
                        items.sort_by(|a, b| {
                            cmp_f64(a.order(None), b.order(None))
                                .then_with(|| utf16_cmp(&a.variant_id, &b.variant_id))
                        });
                        if items.iter().any(|item| emit(&item.variant_id)) {
                            break;
                        }
                    } else if (*include_unavailable
                        || catalog
                            .iter()
                            .find(|item| item.variant_id == id)
                            .is_none_or(|item| item.available))
                        && emit(&id)
                    {
                        break;
                    }
                }
            }
            Offer::Copurchase {
                source: strategy,
                min_confidence,
                min_support,
                limit,
            } => {
                let pairs = self.copurchase(
                    action,
                    strategy.as_deref() == Some("highest_value_item"),
                    *min_confidence,
                    *min_support,
                );
                for (id, score) in pairs
                    .into_iter()
                    .take(limit.unwrap_or(f64::INFINITY) as usize)
                {
                    self.emit(action, source, id, "copurchase", score, None);
                }
            }
            Offer::VariantUpgrade { upgrades } => {
                for u in upgrades {
                    if !self.eligible(&u.to_variant_id, action) {
                        continue;
                    }
                    if let Some(line) = self.context.cart.lines.iter().find(|line| {
                        line.variant_id != u.to_variant_id
                            && u.from_variant_id
                                .as_ref()
                                .is_none_or(|id| id == &line.variant_id)
                            && u.from_product_tag
                                .as_ref()
                                .is_none_or(|tag| line.tags.contains(tag))
                    }) {
                        self.emit(
                            action,
                            source,
                            &u.to_variant_id,
                            "variant_upgrade",
                            1.0,
                            Some((u, line)),
                        );
                    }
                }
            }
        }
    }
}

const MAX_AST_DEPTH: usize = 6;
const MAX_RULES: usize = 256;
const MAX_AST_NODES: usize = 2048;

/// The operator a condition carries as a free string, if it is not one that condition accepts.
/// Set operators and `match` modes are enums, so deserialization already rejects them.
fn invalid_operator(c: &Condition) -> Option<&str> {
    let (op, valid): (&str, &[&str]) = match c {
        Condition::CartAttribute { test, .. }
        | Condition::ProductMetafield { test, .. }
        | Condition::LineAttribute { test, .. }
        | Condition::UtmParam { test, .. } => (
            &test.operator,
            &[
                "exists",
                "not_exists",
                "equals",
                "not_equals",
                "contains",
                "in",
            ],
        ),
        Condition::DiscountCode { operator, .. } => {
            (operator, &["in", "not_in", "exists", "not_exists"])
        }
        Condition::CountryCode { operator, .. } | Condition::CurrencyCode { operator, .. } => {
            (operator, &["in", "not_in"])
        }
        _ => return None,
    };
    (!valid.contains(&op)).then_some(op)
}

#[derive(Clone, Copy)]
enum AstPath<'a> {
    Static(&'a str),
    RuleConditions(usize),
    RuleAction(usize),
    Index(&'a AstPath<'a>, usize),
    GroupConditions(&'a AstPath<'a>),
}

impl std::fmt::Display for AstPath<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Static(s) => f.write_str(s),
            Self::RuleConditions(i) => write!(f, "rules[{i}].conditions"),
            Self::RuleAction(i) => write!(f, "rules[{i}].action"),
            Self::Index(parent, i) => write!(f, "{parent}[{i}]"),
            Self::GroupConditions(parent) => write!(f, "{parent}.conditions"),
        }
    }
}

fn validate_metafield(namespace: &str, key: &str, path: AstPath<'_>, errors: &mut Vec<String>) {
    if blank(namespace) {
        errors.push(format!("{path}: namespace must be non-empty"));
    }
    if blank(key) {
        errors.push(format!("{path}: key must be non-empty"));
    }
}

fn validate_conditions(
    conditions: &[Condition],
    depth: usize,
    path: AstPath<'_>,
    errors: &mut Vec<String>,
    nodes: &mut usize,
) {
    if depth > MAX_AST_DEPTH {
        errors.push(format!(
            "{path}: condition nesting exceeds max AST depth ({MAX_AST_DEPTH})"
        ));
        return;
    }
    for (i, c) in conditions.iter().enumerate() {
        let at = AstPath::Index(&path, i);
        *nodes += 1;
        if *nodes > MAX_AST_NODES {
            errors.push(format!(
                "{at}: ruleset exceeds max AST node count ({MAX_AST_NODES})"
            ));
            return;
        }
        if let Some(op) = invalid_operator(c) {
            errors.push(format!("{at}: invalid operator \"{op}\""));
        }
        if let Condition::ProductMetafield { namespace, key, .. } = c {
            validate_metafield(namespace, key, at, errors);
        }
        match c {
            Condition::InventoryLevel {
                variant_ids,
                min,
                max,
                scope,
            } => {
                if invalid_non_neg_int(*min) {
                    errors.push(format!("{at}: min must be a non-negative safe integer"));
                }
                if invalid_non_neg_int(*max) {
                    errors.push(format!("{at}: max must be a non-negative safe integer"));
                }
                match (min, max) {
                    (None, None) => {
                        errors.push(format!("{at}: inventory_level requires min or max"))
                    }
                    (Some(lo), Some(hi)) if lo > hi => {
                        errors.push(format!("{at}: min cannot exceed max"))
                    }
                    _ => {}
                }
                if variant_ids.as_ref().is_some_and(Vec::is_empty) {
                    errors.push(format!("{at}: variantIds must be non-empty"));
                }
                if let Some(s) = scope.as_deref()
                    && !matches!(s, "any_matching" | "all_matching")
                {
                    errors.push(format!("{at}: invalid scope \"{s}\""));
                }
            }
            Condition::DateWindow {
                after_iso,
                before_iso,
            } => {
                if after_iso.as_deref().is_some_and(|v| instant(v).is_none()) {
                    errors.push(format!(
                        "{at}: afterIso must be an ISO date or zoned timestamp"
                    ));
                }
                if before_iso.as_deref().is_some_and(|v| instant(v).is_none()) {
                    errors.push(format!(
                        "{at}: beforeIso must be an ISO date or zoned timestamp"
                    ));
                }
            }
            Condition::Group { conditions, .. } => {
                if conditions.is_empty() {
                    errors.push(format!("{at}: group conditions must be non-empty"));
                }
                validate_conditions(
                    conditions,
                    depth + 1,
                    AstPath::GroupConditions(&at),
                    errors,
                    nodes,
                )
            }
            Condition::DiscountCode { operator, codes }
                if matches!(operator.as_str(), "in" | "not_in") && codes.is_empty() =>
            {
                errors.push(format!(
                    r#"{at}: operator "{operator}" requires a non-empty "codes" array"#
                ))
            }
            Condition::ScopedCartQuantity { min, max, .. } => {
                if invalid_non_neg_int(*min) {
                    errors.push(format!("{at}: min must be a non-negative safe integer"));
                }
                if invalid_non_neg_int(*max) {
                    errors.push(format!("{at}: max must be a non-negative safe integer"));
                }
                match (min, max) {
                    (None, None) => errors.push(format!(
                        "{at}: scoped_cart_quantity requires min and/or max"
                    )),
                    (Some(lo), Some(hi)) if lo > hi => {
                        errors.push(format!("{at}: min ({lo}) cannot exceed max ({hi})"))
                    }
                    _ => {}
                }
            }
            Condition::CustomerTotalSpent {
                min_cents,
                max_cents,
            }
            | Condition::ScopedCartSubtotal {
                min_cents,
                max_cents,
                ..
            } => {
                if invalid_non_neg_int(*min_cents) {
                    errors.push(format!(
                        "{at}: minCents must be a non-negative safe integer"
                    ));
                }
                if invalid_non_neg_int(*max_cents) {
                    errors.push(format!(
                        "{at}: maxCents must be a non-negative safe integer"
                    ));
                }
                match (min_cents, max_cents) {
                    (None, None) => {
                        let kind = if matches!(c, Condition::CustomerTotalSpent { .. }) {
                            "customer_total_spent"
                        } else {
                            "scoped_cart_subtotal"
                        };
                        errors.push(format!("{at}: {kind} requires minCents and/or maxCents"))
                    }
                    (Some(lo), Some(hi)) if lo > hi => errors.push(format!(
                        "{at}: minCents ({lo}) cannot exceed maxCents ({hi})"
                    )),
                    _ => {}
                }
            }
            Condition::CartSubtotal {
                min_cents,
                max_cents,
            } => {
                if invalid_non_neg_int(*min_cents) {
                    errors.push(format!(
                        "{at}: minCents must be a non-negative safe integer"
                    ));
                }
                if invalid_non_neg_int(*max_cents) {
                    errors.push(format!(
                        "{at}: maxCents must be a non-negative safe integer"
                    ));
                }
                match (min_cents, max_cents) {
                    (None, None) => errors.push(format!(
                        "{at}: cart_subtotal requires minCents and/or maxCents"
                    )),
                    (Some(lo), Some(hi)) if lo > hi => errors.push(format!(
                        "{at}: minCents ({lo}) cannot exceed maxCents ({hi})"
                    )),
                    _ => {}
                }
            }
            Condition::CustomerOrderCount { min, max }
            | Condition::CartLineCount { min, max, .. } => match (min, max) {
                _ if invalid_non_neg_int(*min) || invalid_non_neg_int(*max) => {
                    if invalid_non_neg_int(*min) {
                        errors.push(format!("{at}: min must be a non-negative safe integer"));
                    }
                    if invalid_non_neg_int(*max) {
                        errors.push(format!("{at}: max must be a non-negative safe integer"));
                    }
                    if let (Some(lo), Some(hi)) = (min, max)
                        && lo > hi
                    {
                        errors.push(format!("{at}: min ({lo}) cannot exceed max ({hi})"))
                    }
                }
                (None, None) => {
                    let kind = if matches!(c, Condition::CartLineCount { .. }) {
                        "cart_line_count"
                    } else {
                        "customer_order_count"
                    };
                    errors.push(format!("{at}: {kind} requires min and/or max"));
                }
                (Some(lo), Some(hi)) if lo > hi => {
                    errors.push(format!("{at}: min ({lo}) cannot exceed max ({hi})"))
                }
                _ => {}
            },
            Condition::CartAttribute { test, .. }
            | Condition::ProductMetafield { test, .. }
            | Condition::LineAttribute { test, .. }
            | Condition::UtmParam { test, .. } => {
                if let Condition::ProductMetafield { scope, .. }
                | Condition::LineAttribute { scope, .. } = c
                    && let Some(s) = scope.as_deref()
                    && !matches!(s, "any_line" | "all_lines" | "no_line")
                {
                    errors.push(format!("{at}: invalid scope \"{s}\""));
                }
                match test.operator.as_str() {
                    op @ ("equals" | "not_equals" | "contains") if test.value.is_none() => {
                        errors.push(format!("{at}: operator \"{op}\" requires \"value\""))
                    }
                    "in" if test.values.is_empty() => errors.push(format!(
                        "{at}: operator \"in\" requires a non-empty \"values\" array"
                    )),
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

fn invalid_limit(limit: Option<f64>) -> bool {
    limit.is_some_and(|n| n < 1.0 || n.fract() != 0.0)
}

fn invalid_non_neg_int(value: Option<f64>) -> bool {
    value.is_some_and(|n| {
        !n.is_finite() || n < 0.0 || n.fract() != 0.0 || n > 9_007_199_254_740_991.0
    })
}

impl Offer {
    fn validate(&self, path: AstPath<'_>, errors: &mut Vec<String>) {
        if let Self::MetafieldReferences { namespace, key, .. } = self {
            validate_metafield(namespace, key, path, errors);
        }
        if let Self::CollectionFilter {
            min_price_cents,
            max_price_cents,
            ..
        } = self
        {
            if invalid_non_neg_int(*min_price_cents) {
                errors.push(format!(
                    "{path}: minPriceCents must be a non-negative safe integer"
                ));
            }
            if invalid_non_neg_int(*max_price_cents) {
                errors.push(format!(
                    "{path}: maxPriceCents must be a non-negative safe integer"
                ));
            }
            if let (Some(lo), Some(hi)) = (min_price_cents, max_price_cents)
                && lo > hi
            {
                errors.push(format!("{path}: minPriceCents cannot exceed maxPriceCents"));
            }
        }
        match self {
            Self::StaticVariants { variant_ids, .. } if variant_ids.is_empty() => errors.push(
                format!("{path}: static_variants requires at least one variantId"),
            ),
            Self::MetafieldReferences { limit, .. }
            | Self::CollectionFilter { limit, .. }
            | Self::Copurchase { limit, .. }
                if invalid_limit(*limit) =>
            {
                errors.push(format!("{path}: limit must be a positive integer"))
            }
            Self::VariantUpgrade { upgrades } => {
                if upgrades.is_empty() {
                    errors.push(format!(
                        "{path}: variant_upgrade requires at least one upgrade mapping"
                    ));
                }
                for (i, u) in upgrades.iter().enumerate() {
                    if u.from_variant_id.is_none() && u.from_product_tag.is_none() {
                        errors.push(format!("{path}.upgrades[{i}]: must specify at least one of fromVariantId or fromProductTag"));
                    }
                }
            }
            _ => {}
        }
    }
}

impl Ruleset {
    fn validate(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        let mut seen = HashSet::with_capacity(self.rules.len());
        if blank(&self.id) {
            errors.push("ruleset.id must be non-empty".into());
        }
        if invalid_limit(self.max_results) {
            errors.push("ruleset.maxResults must be a positive integer".into());
        }
        if self.rules.len() > MAX_RULES {
            errors.push(format!("ruleset exceeds max rule count ({MAX_RULES})"));
            return Err(format!(
                "Invalid ruleset AST ({}): {}",
                self.id,
                errors.join("; ")
            ));
        }
        let mut nodes = 0;
        for (i, r) in self.rules.iter().enumerate() {
            if matches!(r.r#match, Mode::Not) {
                errors.push(format!("rules[{i}].match must be \"all\" or \"any\""));
            }
            if blank(&r.id) {
                errors.push(format!("rules[{i}].id must be non-empty"));
            } else if !seen.insert(&r.id) {
                errors.push(format!("duplicate rule id \"{}\"", r.id));
            }
            validate_conditions(
                &r.conditions,
                1,
                AstPath::RuleConditions(i),
                &mut errors,
                &mut nodes,
            );
            r.action.kind.validate(AstPath::RuleAction(i), &mut errors);
        }
        if let Some(action) = &self.fallback_action {
            action
                .kind
                .validate(AstPath::Static("fallbackAction"), &mut errors);
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "Invalid ruleset AST ({}): {}",
                self.id,
                errors.join("; ")
            ))
        }
    }
}

pub fn evaluate_ruleset<'de>(
    input: impl serde::Deserializer<'de, Error = serde_json::Error>,
) -> Result<Value, String> {
    let Request { ruleset, context } = Request::deserialize(input).map_err(request_error)?;
    evaluate(&prepare(ruleset)?, context)
}

fn request_error(e: serde_json::Error) -> String {
    if e.is_data() {
        e.to_string()
    } else {
        "invalid_json".into()
    }
}

fn prepare(mut ruleset: Ruleset) -> Result<Ruleset, String> {
    ruleset.validate()?;
    if ruleset.enabled {
        ruleset
            .rules
            .sort_by(|a, b| cmp_f64(a.priority, b.priority));
    }
    Ok(ruleset)
}

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
pub(crate) fn evaluate_wasm(input: &[u8]) -> Result<Value, String> {
    // The JS loader serializes the ruleset first. Use serde's token boundary
    // rather than searching the JSON for a delimiter that can occur in strings.
    const RULES: &[u8] = br#"{"ruleset":"#;
    const CONTEXT: &[u8] = br#","context":"#;
    const MAX_KEY_BYTES: usize = 64 * 1024; // one WASM page
    thread_local! {
        static PLAN: std::cell::RefCell<Option<(Vec<u8>, Ruleset)>> = const { std::cell::RefCell::new(None) };
    }
    PLAN.with_borrow_mut(|slot| {
        if let Some((key, plan)) = slot.as_ref()
            && let Some(tail) = input.strip_prefix(key.as_slice())
            && let Some(cart) = tail.strip_suffix(b"}")
            && let Ok(context) = serde_json::from_slice(cart)
        {
            return evaluate(plan, context);
        }

        // Decode the entire envelope on a miss. Other key orders, extra fields
        // and malformed contexts continue to use the normal ABI decoder.
        let Request { ruleset, context } = serde_json::from_slice(input).map_err(request_error)?;
        let plan = prepare(ruleset)?;
        let result = evaluate(&plan, context);
        if let Some(body) = input.strip_prefix(RULES) {
            let mut tokens =
                serde_json::Deserializer::from_slice(body).into_iter::<serde::de::IgnoredAny>();
            if let Some(Ok(_)) = tokens.next()
                && body[tokens.byte_offset()..].starts_with(CONTEXT)
            {
                let end = RULES.len() + tokens.byte_offset() + CONTEXT.len();
                if end <= MAX_KEY_BYTES {
                    *slot = Some((input[..end].to_vec(), plan));
                }
            }
        }
        result
    })
}

fn evaluate(ruleset: &Ruleset, context: Context) -> Result<Value, String> {
    for (i, line) in context.cart.lines.iter().enumerate() {
        if invalid_non_neg_int(line.inventory_quantity) {
            return Err(format!(
                "context.cart.lines[{i}]: inventoryQuantity must be a non-negative safe integer"
            ));
        }
    }
    for (i, item) in context.catalog.iter().enumerate() {
        if invalid_non_neg_int(item.inventory_quantity) {
            return Err(format!(
                "context.catalog[{i}]: inventoryQuantity must be a non-negative safe integer"
            ));
        }
    }
    let mut matched = Vec::new();
    let mut results = Results {
        context: &context,
        cart_ids: context
            .cart
            .lines
            .iter()
            .map(|line| line.variant_id.as_str())
            .collect(),
        seen: HashSet::new(),
        candidates: Vec::new(),
        limit: ruleset.max_results.unwrap_or(12.0) as usize,
    };
    let mut fallback = false;
    let mut copy_override = None;
    if ruleset.enabled {
        if invalid_non_neg_int(Some(context.cart.subtotal_cents)) {
            return Err("Invalid cart.subtotalCents".into());
        }
        if invalid_non_neg_int(Some(context.customer.order_count)) {
            return Err("Invalid customer.orderCount".into());
        }
        let index = IndexedContext::new(&context);
        let mut copy_cache = CopyCache::new(index.total_quantity);
        let mut suppressed = false;
        for rule in &ruleset.rules {
            let suppress = matches!(rule.action.kind, Offer::NoProducts);
            if !suppress && results.candidates.len() >= results.limit {
                continue;
            }
            if !rule.conditions.is_empty()
                && rule.r#match.combine(&rule.conditions, |c| c.truth(&index)) != Truth::True
            {
                continue;
            }
            matched.push(&rule.id);
            let copy = results.execute(&rule.action, &rule.id, &index, &mut copy_cache);
            if suppress || copy_override.is_none() {
                copy_override = copy;
            }
            suppressed = suppress;
            if rule.stop_on_match || suppressed {
                break;
            }
        }
        if !suppressed
            && results.candidates.is_empty()
            && let Some(action) = &ruleset.fallback_action
        {
            if matches!(action.kind, Offer::NoProducts) {
                copy_override = None;
            } else {
                let fallback_copy =
                    results.execute(action, "__fallback__", &index, &mut copy_cache);
                fallback = !results.candidates.is_empty();
                if fallback && copy_override.is_none() {
                    copy_override = fallback_copy;
                }
            }
        }
    }
    let mut result = json!({"rulesetId":ruleset.id,"candidates":results.candidates,"usedFallback":fallback,
        "matchedRuleIds":matched,"evaluationTimeMs":0});
    if let Some(copy) = copy_override {
        result["copyOverride"] = copy;
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: Value) -> Value {
        json!({
            "ruleset": {"id":"rs","enabled":true,"rules":[
                {"id":"r","conditions":[],"match":"all","action": action}
            ]},
            "context":{"cart":{"currencyCode":"usd","subtotalCents":1200,"lines":[
                {"productId":"p","variantId":"a","tags":["book"],"quantity":2,"unitPriceCents":600}
            ]}}
        })
    }

    #[test]
    fn signed_zero_priorities_preserve_input_order_and_numeric_shape() {
        let mut req =
            request(json!({"type":"static_variants","variantIds":["b"],"discountPercent":10.0}));
        let first = &mut req["ruleset"]["rules"][0];
        first["priority"] = json!(0.0);
        let mut second = first.clone();
        second["priority"] = json!(-0.0);
        second["id"] = json!("second");
        second["action"] =
            json!({"type":"static_variants","variantIds":["c"],"discountPercent":12.5});
        req["ruleset"]["rules"].as_array_mut().unwrap().push(second);
        let result = evaluate_ruleset(req).unwrap();
        assert_eq!(result["matchedRuleIds"], json!(["r", "second"]));
        assert_eq!(result["candidates"][0]["discountPercent"], json!(10));
        assert_eq!(result["candidates"][1]["discountPercent"], json!(12.5));
    }

    #[test]
    fn rejects_malformed_disabled_rulesets_before_evaluating() {
        let mut req = request(json!({"type":"variant_upgrade","upgrades":[{"toVariantId":"a"}]}));
        req["ruleset"]["enabled"] = json!(false);
        req["ruleset"]["maxResults"] = json!(0.5);
        req["ruleset"]["rules"][0]["conditions"] = json!([
            {"type":"cart_subtotal","maxCents":1,"minCents":3},
            {"type":"utm_param","param":"path","operator":"in"}
        ]);
        let error = evaluate_ruleset(req).unwrap_err();
        assert_eq!(
            error,
            concat!(
                "Invalid ruleset AST (rs): ruleset.maxResults must be a positive integer; ",
                "rules[0].conditions[0]: minCents (3) cannot exceed maxCents (1); ",
                "rules[0].conditions[1]: operator \"in\" requires a non-empty \"values\" array; ",
                "rules[0].action.upgrades[0]: must specify at least one of fromVariantId or fromProductTag"
            )
        );
    }

    #[test]
    fn depth_limit_counts_outer_conditions_as_one() {
        let mut req = request(json!({"type":"static_variants","variantIds":["b"]}));
        let mut condition = json!({"type":"cart_subtotal","minCents":1});
        for depth in 1..=7 {
            req["ruleset"]["rules"][0]["conditions"] = json!([condition]);
            let result = evaluate_ruleset(req.clone());
            if depth <= 6 {
                assert_eq!(result.unwrap()["matchedRuleIds"], json!(["r"]));
            } else {
                assert!(
                    result
                        .unwrap_err()
                        .ends_with("condition nesting exceeds max AST depth (6)")
                );
            }
            condition = json!({"type":"group","match":"all","conditions":[condition]});
        }
    }

    #[test]
    fn collection_respects_utf16_ties_and_availability() {
        let mut req = request(json!({"type":"collection_filter","collectionId":"c","limit":1}));
        req["context"]["catalog"] = json!([
            {"variantId":"x","collectionIds":["c"],"priceCents":1,"available":false},
            {"variantId":"\u{e000}","collectionIds":["c"],"priceCents":1,"available":true},
            {"variantId":"😀","collectionIds":["c"],"priceCents":1,"available":true}
        ]);
        let result = evaluate_ruleset(req).unwrap();
        assert_eq!(result["candidates"].as_array().unwrap().len(), 1);
        assert_eq!(result["candidates"][0]["variantId"], "😀");
    }

    #[test]
    fn upgrades_require_same_line_and_skip_self() {
        let req = request(
            json!({"type":"variant_upgrade","excludeInCart":false,"upgrades":[
                {"fromVariantId":"a","toVariantId":"a"},
                {"fromVariantId":"a","fromProductTag":"other","toVariantId":"b"},
                {"fromVariantId":"a","fromProductTag":"book","toVariantId":"c","label":"plus","priceDeltaCents":50}
            ]}),
        );
        let result = evaluate_ruleset(req).unwrap();
        assert_eq!(
            result["candidates"],
            json!([{"variantId":"c","score":1.0,"badge":"plus","priceDeltaCents":50,
            "actionType":"variant_upgrade","sourceRuleId":"r","upgradeFromVariantId":"a","customAttributes":[]}])
        );
    }

    #[test]
    fn copurchase_keeps_best_support_qualified_score_per_variant() {
        let mut req =
            request(json!({"type":"copurchase","source":"highest_value_item","minSupport":0.5}));
        req["context"]["copurchaseEdges"] = json!([
            {"targetVariantId":"y","sourceProductId":"p","support":0.1,"confidence":1,"cooccurrenceCount":1},
            {"targetVariantId":"x","sourceProductId":"p","support":0.5,"confidence":0.8,"cooccurrenceCount":1},
            {"targetVariantId":"x","sourceProductId":"p","support":0.9,"confidence":0.1,"cooccurrenceCount":2}
        ]);
        let result = evaluate_ruleset(req).unwrap();
        assert_eq!(result["candidates"].as_array().unwrap().len(), 1);
        assert_eq!(
            result["candidates"][0]["score"],
            0.8 * (1.0 + std::f64::consts::LN_2 * 0.01)
        );
    }

    #[test]
    fn every_predicate_must_match_and_nor_rejects_either_child() {
        let mut req = request(json!({"type":"static_variants","variantIds":["b"]}));
        req["context"]["customer"] = json!({"tags":["vip"],"orderCount":4,"isSubscriber":true});
        req["context"]["utm"] = json!({"ref":"referral"});
        req["context"]["cart"]["lines"][0]["attributes"] = json!([{"key":"gift","value":"yes"}]);
        req["ruleset"]["rules"][0]["conditions"] = json!([
            {"type":"cart_contains_product","operator":"all","productIds":["p"]},
            {"type":"cart_contains_variant","operator":"any","variantIds":["a"]},
            {"type":"cart_contains_collection","operator":"none","collectionIds":["other"]},
            {"type":"cart_contains_tag","operator":"any","tags":["book"]},
            {"type":"cart_contains_sku","operator":"none","skus":[""]},
            {"type":"cart_subtotal","minCents":1200},
            {"type":"cart_line_count","min":2,"mode":"total_quantity"},
            {"type":"cart_line_count","max":1},
            {"type":"line_attribute","key":"gift","scope":"all_lines","operator":"equals","value":"yes"},
            {"type":"line_attribute","key":"gift","scope":"no_line","operator":"not_exists"},
            {"type":"customer_tag","operator":"all","tags":["vip"]},
            {"type":"customer_subscriber","isSubscriber":true},
            {"type":"customer_order_count","min":4},
            {"type":"currency_code","operator":"in","currencies":["USD"]},
            {"type":"utm_param","param":"ref","operator":"contains","value":"ref"},
            {"type":"group","match":"not","conditions":[
                {"type":"country_code","operator":"in","countries":["FR"]},
                {"type":"country_code","operator":"in","countries":["BE"]}
            ]}
        ]);
        assert_eq!(
            evaluate_ruleset(req.clone()).unwrap()["matchedRuleIds"],
            json!([])
        );
        req["context"]["countryCode"] = json!("de");
        assert_eq!(
            evaluate_ruleset(req.clone()).unwrap()["matchedRuleIds"],
            json!(["r"])
        );
        for country in ["fr", "BE"] {
            req["context"]["countryCode"] = json!(country);
            assert_eq!(
                evaluate_ruleset(req.clone()).unwrap()["matchedRuleIds"],
                json!([])
            );
        }
    }

    #[test]
    fn unknown_country_code_propagates_through_groups_and_fails_closed() {
        let leaf = |op: &str| json!({"type":"country_code","operator":op,"countries":["US"]});
        let group = |mode: &str, conditions: Vec<Value>| json!({"type":"group","match":mode,"conditions":conditions});
        let at_least_100 = json!({"type":"cart_subtotal","minCents":100});
        let below_100 = json!({"type":"cart_subtotal","maxCents":99});
        let rule = |id: &str, mode: &str, conditions: Vec<Value>| {
            json!({"id":id,"match":mode,"conditions":conditions,
                "action":{"type":"static_variants","variantIds":["a"]}})
        };
        let mut req = request(json!({"type":"static_variants","variantIds":["a"]}));
        req["ruleset"]["rules"] = json!([
            rule("in", "all", vec![leaf("in")]),
            rule("not-in", "all", vec![leaf("not_in")]),
            rule("not(in)", "all", vec![group("not", vec![leaf("in")])]),
            rule(
                "not(not-in)",
                "all",
                vec![group("not", vec![leaf("not_in")])]
            ),
            rule(
                "not(not(in))",
                "all",
                vec![group("not", vec![group("not", vec![leaf("in")])])]
            ),
            rule(
                "all(not-in)",
                "all",
                vec![group("all", vec![leaf("not_in")])]
            ),
            rule(
                "any(not-in,in)",
                "all",
                vec![group("any", vec![leaf("not_in"), leaf("in")])]
            ),
            rule(
                "all(subtotal,not(in))",
                "all",
                vec![group(
                    "all",
                    vec![at_least_100.clone(), group("not", vec![leaf("in")])]
                )]
            ),
            rule(
                "rule-any(not(in))",
                "any",
                vec![group("not", vec![leaf("in")])]
            ),
            rule(
                "any(subtotal,in)",
                "all",
                vec![group("any", vec![at_least_100.clone(), leaf("in")])]
            ),
            rule(
                "rule-any(subtotal,in)",
                "any",
                vec![at_least_100.clone(), leaf("in")]
            ),
            rule(
                "not(all(subtotal<100,in))",
                "all",
                vec![group(
                    "not",
                    vec![group("all", vec![below_100, leaf("in")])]
                )]
            ),
        ]);
        let known = [
            "any(subtotal,in)",
            "rule-any(subtotal,in)",
            "not(all(subtotal<100,in))",
        ];
        let matched =
            |req: &Value| evaluate_ruleset(req.clone()).unwrap()["matchedRuleIds"].clone();
        for country in [Value::Null, json!("")] {
            req["context"]["countryCode"] = country;
            assert_eq!(matched(&req), json!(known));
        }
        if let Some(ctx) = req["context"].as_object_mut() {
            ctx.remove("countryCode");
        }
        assert_eq!(matched(&req), json!(known));
        req["context"]["countryCode"] = json!("ca");
        let mut expected = vec![
            "not-in",
            "not(in)",
            "all(not-in)",
            "any(not-in,in)",
            "all(subtotal,not(in))",
            "rule-any(not(in))",
        ];
        expected.extend(known);
        assert_eq!(matched(&req), json!(expected));
        req["context"]["countryCode"] = json!("us");
        let mut expected = vec!["in", "not(not-in)", "not(not(in))", "any(not-in,in)"];
        expected.extend(known);
        assert_eq!(matched(&req), json!(expected));
    }

    #[test]
    fn kleene_combine_short_circuits_only_on_known_values() {
        use Truth::{False, True, Unknown};
        let cases = [
            (Mode::All, vec![True, Unknown], Unknown),
            (Mode::All, vec![Unknown, False], False),
            (Mode::All, vec![True, True], True),
            (Mode::Any, vec![Unknown, True], True),
            (Mode::Any, vec![False, Unknown], Unknown),
            (Mode::Any, vec![False, False], False),
            (Mode::Not, vec![Unknown, True], False),
            (Mode::Not, vec![False, Unknown], Unknown),
            (Mode::Not, vec![False, False], True),
            (Mode::All, vec![], True),
            (Mode::Any, vec![], False),
            (Mode::Not, vec![], True),
        ];
        for (mode, values, expected) in cases {
            assert_eq!(mode.combine(&values, |t| *t), expected);
        }
    }

    #[test]
    fn orders_stably_filters_then_deduplicates_without_changing_static_scores() {
        let mut req = request(json!({"type":"static_variants","variantIds":["a","b","b","c"]}));
        req["ruleset"]["rules"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"next","match":"any","conditions":[],
            "action":{"type":"static_variants","variantIds":["c","d"]},"stopOnMatch":true}));
        req["ruleset"]["rules"].as_array_mut().unwrap().push(
            json!({"id":"first","priority":-1,"match":"all","conditions":[],
            "action":{"type":"static_variants","variantIds":["b"]}}),
        );
        let result = evaluate_ruleset(req).unwrap();
        assert_eq!(result["matchedRuleIds"], json!(["first", "r", "next"]));
        let candidates = result["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 3);
        assert_eq!(
            candidates[1],
            json!({"sourceRuleId":"r","variantId":"c","score":0.25,
            "actionType":"static_variants","customAttributes":[]})
        );
    }
}
