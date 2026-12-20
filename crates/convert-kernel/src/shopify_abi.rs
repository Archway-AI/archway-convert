#![cfg_attr(
    not(all(feature = "discounts", feature = "cart-transform")),
    allow(dead_code)
)]
//! Shopify 2026-10 Function GraphQL JSON adapters.
//!
//! Every entry point takes the raw Function input bytes and returns the `{"operations":[...]}`
//! JSON text. Anything unexpected (malformed JSON, tampered digest, missing filter data, bad
//! money) fails closed to `{"operations":[]}`, matching the TypeScript reference extensions.
//!
//! Size matters: both isolated Function builds must stay under 256 KiB. The adapters therefore
//! reuse the kernel's own evaluators and write JSON text directly.
use crate::utf16_cmp;
use serde_json::{Map, Value};

type M = Map<String, Value>;
const SAFE: i64 = 9_007_199_254_740_991;
const EMPTY: &str = r#"{"operations":[]}"#;

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn itoa(v: i64) -> String {
    let mut digits = Vec::new();
    let mut n = v.unsigned_abs();
    loop {
        digits.push(b'0' + (n % 10) as u8);
        n /= 10;
        if n == 0 {
            break;
        }
    }
    if v < 0 {
        digits.push(b'-');
    }
    digits.reverse();
    String::from_utf8(digits).unwrap_or_default()
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend(((data.len() as u64) * 8).to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let (a, b) = (w[i - 15], w[i - 2]);
            let s0 = a.rotate_right(7) ^ a.rotate_right(18) ^ (a >> 3);
            let s1 = b.rotate_right(17) ^ b.rotate_right(19) ^ (b >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let mut v = h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7]
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            let t2 = s0.wrapping_add(maj);
            v = [
                t1.wrapping_add(t2),
                v[0],
                v[1],
                v[2],
                v[3].wrapping_add(t1),
                v[4],
                v[5],
                v[6],
            ];
        }
        for (x, y) in h.iter_mut().zip(v) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = String::new();
    for x in h {
        for shift in (0..8).rev() {
            out.push(char::from(
                b"0123456789abcdef"[(x >> (shift * 4) & 15) as usize],
            ));
        }
    }
    out
}

/// Minor-unit digits per code above: 0 for BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND
/// VUV XAF XOF XPF, 3 for BHD IQD JOD KWD LYD OMR TND, 4 for CLF UYW and 2 for everything else.
const DIGITS: &str = "222222222222223022222222222240222222202222222222222202222222222320230222020322222223222222222222222222223222222022220222222222222222222232222220202422002022200222222";
const CURRENCIES: &str = "AEDAFNALLAMDANGAOAARSAUDAWGAZNBAMBBDBDTBGNBHDBIFBMDBNDBOBBRLBSDBTNBWPBYNBZDCADCDFCHFCLFCLPCNYCOPCRCCUCCUPCVECZKDJFDKKDOPDZDEGPERNETBEURFJDFKPGBPGELGHSGIPGMDGNFGTQGYDHKDHNLHRKHTGHUFIDRILSINRIQDIRRISKJMDJODJPYKESKGSKHRKMFKPWKRWKWDKYDKZTLAKLBPLKRLRDLSLLYDMADMDLMGAMKDMMKMNTMOPMRUMURMVRMWKMXNMYRMZNNADNGNNIONOKNPRNZDOMRPABPENPGKPHPPKRPLNPYGQARRONRSDRUBRWFSARSBDSCRSDGSEKSGDSHPSLESLLSOSSRDSSPSTNSVCSYPSZLTHBTJSTMTTNDTOPTRYTTDTWDTZSUAHUGXUSDUYIUYUUYWUZSVESVNDVUVWSTXAFXCDXCGXDRXOFXPFXSUYERZARZMWZWGZWL";

/// ISO-4217 minor-unit digits. `None` for anything but a known uppercase code.
pub fn currency_digits(code: &str) -> Option<usize> {
    let at = CURRENCIES
        .as_bytes()
        .as_chunks::<3>()
        .0
        .iter()
        .position(|c| c == code.as_bytes())?;
    Some(usize::from(DIGITS.as_bytes()[at] - b'0'))
}

/// Parse a Shopify decimal `amount` of `money_currency` into `currency` minor units.
/// Rejects other currencies, signs, non-digits, fractional minor units and unsafe integers.
pub fn minor_units(money_currency: &str, amount: &str, currency: &str) -> Option<i64> {
    let digits = currency_digits(currency)?;
    let (whole, fraction) = amount.split_once('.').unwrap_or((amount, "0"));
    // Digits beyond the currency's exponent must all be zero.
    if money_currency != currency || whole.is_empty() || fraction.is_empty() {
        return None;
    }
    let mut padded = fraction.bytes().chain(std::iter::repeat(b'0'));
    let mut value = 0_i64;
    for b in whole.bytes().chain(padded.by_ref().take(digits)) {
        if !b.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(i64::from(b - b'0'))?;
        if value > SAFE {
            return None;
        }
    }
    let rest = fraction.len().saturating_sub(digits);
    let tail = fraction.bytes().skip(digits).take(rest);
    tail.into_iter().all(|b| b == b'0').then_some(value)
}

/// Exact decimal string for `amount` minor units, e.g. `1250 KWD -> "1.250"`.
pub fn format_minor_units(amount: i64, currency: &str) -> Option<String> {
    let digits = currency_digits(currency)?;
    if !(0..=SAFE).contains(&amount) {
        return None;
    }
    let scale = 10_i64.pow(digits as u32);
    let mut out = itoa(amount / scale);
    if digits > 0 {
        let fraction = itoa(amount % scale);
        out.push('.');
        for _ in fraction.len()..digits {
            out.push('0');
        }
        out.push_str(&fraction);
    }
    Some(out)
}

fn ws(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}
fn is_id(s: &str) -> bool {
    !s.is_empty() && s.encode_utf16().count() <= 256 && !s.starts_with(ws) && !s.ends_with(ws)
}
/// JavaScript parses `10.0`, `1e2` and `-0.0` as the integers `10`, `100` and `0`. Re-type every
/// integral float inside the safe range so schema checks and canonical digests see what the
/// TypeScript reference sees.
fn normalize(v: &mut Value) {
    match v {
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f.is_finite() && f.fract() == 0.0 && f.abs() <= SAFE as f64 {
                *v = Value::from(f as i64);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(normalize),
        Value::Object(m) => m.values_mut().for_each(normalize),
        _ => {}
    }
}
fn at<'a>(m: &'a M, k: &str) -> &'a Value {
    m.get(k).unwrap_or(&Value::Null)
}
fn text<'a>(m: &'a M, k: &str) -> Option<&'a str> {
    m.get(k)?.as_str()
}
fn strs(m: &M, k: &str) -> Vec<String> {
    let mut out = Vec::new();
    for v in at(m, k).as_array().map_or(&[][..], |a| a) {
        out.extend(v.as_str().map(str::to_owned));
    }
    out
}
/// Drop the trailing ASCII separator of a hand-built list.
fn chop(s: &mut String) {
    s.truncate(s.len().saturating_sub(1));
}
fn dump(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_default()
}
fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}
/// Strict key set: only `allowed` keys, every `required` key present.
fn keys_ok(m: &M, allowed: &[&str], required: &[&str]) -> bool {
    m.keys()
        .all(|k| allowed.iter().any(|l| word(l, k).is_some()))
        && required.iter().all(|r| m.contains_key(*r))
}
/// Position of `k` in the space-separated `list` (no std searcher code).
fn word(list: &str, k: &str) -> Option<usize> {
    let (mut n, mut start) = (0, 0);
    for (i, b) in list.bytes().chain(*b" ").enumerate() {
        if b == b' ' {
            if &list[start..i] == k {
                return Some(n);
            }
            n += 1;
            start = i + 1;
        }
    }
    None
}
/// A percentage in (0, 100] with at most six decimals as exact micro-percent.
fn pct(v: &Value) -> Option<i64> {
    let f = v.as_f64()?;
    let micro = (f * 1e6).round();
    (f > 0.0 && f <= 100.0 && micro / 1e6 == f).then_some(micro as i64)
}
fn percentage(amount: i64, micro: i64) -> i64 {
    ((i128::from(amount) * i128::from(micro) + 50_000_000) / 100_000_000) as i64
}
/// Shopify product filter data `[{<name>, <flag>}]`: the last entry per wanted name wins and a
/// missing or non-boolean flag is an error. Returns the wanted names whose flag is true.
fn pick<'a>(
    product: &'a M,
    list: &str,
    name: &str,
    flag: &str,
    wanted: &[String],
) -> Option<Vec<&'a str>> {
    // Absent or null means no data; anything else must be an array of objects, even when no
    // name is wanted.
    let entries = match product.get(list) {
        None | Some(Value::Null) => &[][..],
        Some(Value::Array(a)) if a.iter().all(Value::is_object) => a.as_slice(),
        _ => return None,
    };
    let mut on = Vec::new();
    for w in wanted {
        let entry = entries.iter().rfind(|e| e[name] == w.as_str())?;
        if entry[flag].as_bool()? {
            on.push(entry[name].as_str()?);
        }
    }
    Some(on)
}
fn money(v: &Value, currency: &str) -> Option<i64> {
    let m = v.as_object()?;
    minor_units(text(m, "currencyCode")?, text(m, "amount")?, currency)
}

/// Stable insertion sort: carts and manifests are tiny, and it avoids std's sort code size.
fn isort<T>(v: &mut [T], cmp: impl Fn(&T, &T) -> std::cmp::Ordering) {
    for i in 1..v.len() {
        let mut j = i;
        while j > 0 && cmp(&v[j - 1], &v[j]).is_gt() {
            v.swap(j - 1, j);
            j -= 1;
        }
    }
}
/// Re-emit validated JSON exactly like `JSON.stringify` of the Zod output, whose object keys
/// follow the schema declaration order given by `order` (never the input order).
fn canon(v: &Value, order: &str, out: &mut String) {
    match v {
        Value::Object(m) => {
            let rank = |k: &str| word(order, k);
            let mut keys: Vec<&String> = m.keys().collect();
            isort(&mut keys, |a, b| rank(a).cmp(&rank(b)));
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&quote(k));
                out.push(':');
                canon(at(m, k), order, out);
            }
            out.push('}');
        }
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canon(x, order, out);
            }
            out.push(']');
        }
        Value::Number(n) if n.as_f64().is_some_and(|f| (1e-6..1e-5).contains(&f)) => {
            // JS prints these without an exponent; serde_json does not.
            let micro = (n.as_f64().unwrap_or_default() * 1e6 + 0.5) as u8;
            out.push_str("0.00000");
            out.push(char::from(b'0' + micro));
        }
        other => out.push_str(&dump(other)),
    }
}
fn digest_ok(body: &str, expected: &Value) -> bool {
    expected.as_str() == Some(sha256_hex(body.as_bytes()).as_str())
}
fn distinct(items: &[&Value]) -> bool {
    (0..items.len()).all(|i| !items[..i].contains(&items[i]))
}

#[cfg(feature = "discounts")]
mod discount {
    use super::*;
    use crate::discounts::{
        Attribute as KAttribute, Cart, Gift as KGift, Line as KLine, LineFilter as KFilter,
        Request, Rule as KRule, Scope, Tier as KTier,
    };

    const ORDER: &str = "type key message currencyCode enabled excludedTag excludedTags \
        excludedVariantIds combinesWith requiredTag requiredCollectionId productIds scope \
        discountClass thresholdCents rewardType giftVariantId quantity customAttributes variantIds \
        buyQuantity getQuantity minQuantity discountCents discountPercent percentOff fixedCentsOff \
        fixedUnitPriceCents fixedPriceCents label buyFilter getFilter tiers maxUsesPerOrder \
        orderDiscounts productDiscounts shippingDiscounts value";
    macro_rules! base {
        () => {
            "type key message currencyCode enabled excludedTag excludedTags excludedVariantIds \
             combinesWith"
        };
    }

    /// Strict allowed and required keys of the Zod `rule` union member for this rule.
    fn shape(kind: &str, ids: bool) -> Option<(&'static str, &'static str)> {
        Some(match (kind, ids) {
            ("quantity_break", _) => (
                concat!(
                    base!(),
                    " requiredTag requiredCollectionId productIds scope tiers maxUsesPerOrder"
                ),
                "type key message currencyCode tiers",
            ),
            ("tiered_spend", _) => (
                "type key currencyCode enabled excludedTag excludedTags excludedVariantIds \
                 combinesWith discountClass tiers",
                "type key currencyCode tiers",
            ),
            ("free_shipping", _) => (
                concat!(base!(), " thresholdCents"),
                "type key currencyCode thresholdCents",
            ),
            ("free_gwp", _) => (
                concat!(
                    base!(),
                    " thresholdCents giftVariantId quantity customAttributes"
                ),
                "type key message currencyCode thresholdCents giftVariantId",
            ),
            ("bundle", true) => (
                concat!(base!(), " variantIds discountPercent maxUsesPerOrder"),
                "type key message currencyCode variantIds discountPercent",
            ),
            ("bundle", false) => (
                concat!(
                    base!(),
                    " quantity fixedPriceCents buyFilter getFilter maxUsesPerOrder"
                ),
                "type key message currencyCode quantity fixedPriceCents",
            ),
            ("bxgy", _) => (
                concat!(
                    base!(),
                    " buyQuantity getQuantity discountPercent buyFilter getFilter maxUsesPerOrder"
                ),
                "type key message currencyCode buyQuantity getQuantity discountPercent",
            ),
            _ => return None,
        })
    }

    fn id(v: &Value) -> bool {
        v.as_str().is_some_and(is_id)
    }
    fn ids_of(v: &Value, min: usize) -> bool {
        v.as_array()
            .is_some_and(|a| a.len() >= min && a.iter().all(id))
    }
    fn int_min(v: &Value, min: i64) -> bool {
        v.as_i64().is_some_and(|n| (min..=SAFE).contains(&n))
    }
    fn flags(v: &Value) -> bool {
        v.as_object().is_some_and(|o| {
            keys_ok(
                o,
                &["orderDiscounts productDiscounts shippingDiscounts"],
                &[],
            ) && o.values().all(Value::is_boolean)
        })
    }
    fn filter(v: &Value) -> bool {
        v.as_object().is_some_and(|o| {
            keys_ok(o, &["requiredTag requiredCollectionId productIds"], &[])
                && o.iter().all(|(k, v)| match k.as_str() {
                    "productIds" => ids_of(v, 1),
                    _ => id(v),
                })
        })
    }
    fn gift_attributes(v: &Value) -> bool {
        v.as_array().is_some_and(|a| {
            a.len() <= 10
                && a.iter().all(|x| {
                    x.as_object().is_some_and(|o| {
                        keys_ok(o, &["key value"], &["key", "value"])
                            && id(at(o, "key"))
                            && at(o, "value")
                                .as_str()
                                .is_some_and(|s| s.encode_utf16().count() <= 256)
                    })
                })
        })
    }
    /// One rule field against its Zod schema (the key sets already match the rule type).
    fn field_ok(k: &str, v: &Value) -> bool {
        match k {
            "type" | "tiers" => true,
            "enabled" => v.is_boolean(),
            "currencyCode" => v
                .as_str()
                .is_some_and(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase())),
            "excludedTags" | "excludedVariantIds" => ids_of(v, 0),
            "productIds" => ids_of(v, 1),
            "combinesWith" => flags(v),
            "scope" => ["per_variant", "per_product", "mix_and_match"]
                .iter()
                .any(|s| v == s),
            "discountClass" => v == "product" || v == "order",
            "thresholdCents" | "fixedPriceCents" => int_min(v, 0),
            "quantity" | "buyQuantity" | "getQuantity" | "maxUsesPerOrder" => int_min(v, 1),
            "discountPercent" => pct(v).is_some(),
            "variantIds" => {
                ids_of(v, 2)
                    && v.as_array()
                        .is_some_and(|a| distinct(&a.iter().collect::<Vec<_>>()))
            }
            "customAttributes" => gift_attributes(v),
            "buyFilter" | "getFilter" => filter(v),
            _ => id(v),
        }
    }
    fn quantity_tiers(tiers: &[Value]) -> bool {
        let mut last = 1;
        tiers.iter().all(|t| {
            let Some(t) = t.as_object() else { return false };
            let Some(min) = t.get("minQuantity").and_then(Value::as_i64) else {
                return false;
            };
            let ok = t.len() == 2
                && min > last
                && min <= SAFE
                && t.iter().any(|(k, v)| match k.as_str() {
                    "percentOff" => int_min(v, 1) && v.as_i64() <= Some(100),
                    "fixedCentsOff" => int_min(v, 1),
                    "fixedUnitPriceCents" => int_min(v, 0),
                    _ => false,
                });
            last = min;
            ok
        })
    }
    fn spend_tiers(tiers: &[Value]) -> bool {
        let thresholds: Vec<&Value> = tiers.iter().map(|t| &t["thresholdCents"]).collect();
        distinct(&thresholds)
            && tiers.iter().all(|t| {
                let Some(t) = t.as_object() else { return false };
                // A tier missing its reward key is rejected by `keys_ok`, never indexed.
                let (reward, amount) = match text(t, "rewardType") {
                    Some("fixed_discount") => ("discountCents", int_min(at(t, "discountCents"), 1)),
                    Some("percent_discount") => {
                        ("discountPercent", pct(at(t, "discountPercent")).is_some())
                    }
                    _ => return false,
                };
                let allowed = ["thresholdCents rewardType label discountCents discountPercent"];
                keys_ok(
                    t,
                    &allowed,
                    &["thresholdCents", "rewardType", "label", reward],
                ) && t.len() == 4
                    && amount
                    && int_min(at(t, "thresholdCents"), 0)
                    && id(at(t, "label"))
            })
    }

    /// Zod `rule` union: strict key sets per type, defaults and canonical tier order.
    fn rule(r: &mut M) -> Option<()> {
        let kind = text(r, "type")?.to_owned();
        let (allowed, required) = shape(&kind, r.contains_key("variantIds"))?;
        if !keys_ok(r, &[allowed], &[]) || !required.split(' ').all(|k| r.contains_key(k)) {
            return None;
        }
        if !r.iter().all(|(k, v)| field_ok(k, v)) {
            return None;
        }
        let tiers = r
            .get("tiers")
            .and_then(Value::as_array)
            .map_or(&[][..], |a| a);
        let tiers_ok = match kind.as_str() {
            "quantity_break" => quantity_tiers(tiers),
            "tiered_spend" => spend_tiers(tiers),
            _ => true,
        };
        if !tiers_ok || (r.contains_key("tiers") && tiers.is_empty()) {
            return None;
        }
        match kind.as_str() {
            "quantity_break" if !r.contains_key("scope") => {
                r.insert("scope".into(), "per_variant".into());
            }
            "tiered_spend" => {
                let tiers = r.get_mut("tiers")?.as_array_mut()?;
                isort(tiers, |a, b| {
                    a["thresholdCents"]
                        .as_i64()
                        .cmp(&b["thresholdCents"].as_i64())
                });
            }
            "free_gwp" => {
                for (k, v) in [
                    ("quantity", Value::from(1)),
                    ("customAttributes", Value::Array(Vec::new())),
                ] {
                    if !r.contains_key(k) {
                        r.insert(k.into(), v);
                    }
                }
            }
            _ => {}
        }
        Some(())
    }

    struct Manifest {
        rules: Vec<M>,
        shopify: bool,
        tags: Vec<String>,
        collections: Vec<String>,
    }
    /// Append a string, or every string of an array.
    fn gather(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::String(s) if !out.contains(s) => out.push(s.clone()),
            Value::Array(a) => a.iter().for_each(|x| gather(x, out)),
            _ => {}
        }
    }
    fn enabled(r: &M) -> bool {
        r.get("enabled") != Some(&Value::Bool(false))
    }

    /// `parseFunctionManifest`: schema, defaults, canonical order and SHA-256 digest.
    fn manifest(input: &mut Value) -> Option<Manifest> {
        let m = input.as_object_mut()?;
        let top = ["version", "target", "rules", "digest"];
        if !keys_ok(m, &["version target rules digest"], &top) || at(m, "version") != 1 {
            return None;
        }
        let target = at(m, "target")
            .as_str()
            .filter(|t| *t == "commerce_wasm" || *t == "shopify_function")?
            .to_owned();
        let mut rules = Value::Array(std::mem::take(m.get_mut("rules")?.as_array_mut()?));
        let Value::Array(list) = &mut rules else {
            return None;
        };
        for r in list.iter_mut() {
            rule(r.as_object_mut()?)?;
        }
        let keys: Vec<&Value> = list.iter().map(|r| &r["key"]).collect();
        if !distinct(&keys) {
            return None;
        }
        let mut body = format!("{{\"version\":1,\"target\":\"{target}\",\"rules\":");
        canon(&rules, ORDER, &mut body);
        body.push('}');
        if !digest_ok(&body, at(m, "digest")) {
            return None;
        }
        let (mut tags, mut collections) = (Vec::new(), Vec::new());
        let mut out = Vec::new();
        let Value::Array(list) = rules else {
            return None;
        };
        for r in list {
            let Value::Object(r) = r else { return None };
            if enabled(&r) {
                for k in ["excludedTag", "excludedTags"] {
                    gather(at(&r, k), &mut tags);
                }
                // Only quantity breaks, BXGY and fixed-price bundles allow these keys.
                for f in [at(&r, "buyFilter"), at(&r, "getFilter")] {
                    if let Some(f) = f.as_object() {
                        gather(at(f, "requiredTag"), &mut tags);
                        gather(at(f, "requiredCollectionId"), &mut collections);
                    }
                }
                gather(at(&r, "requiredTag"), &mut tags);
                gather(at(&r, "requiredCollectionId"), &mut collections);
            }
            out.push(r);
        }
        Some(Manifest {
            rules: out,
            shopify: target == "shopify_function",
            tags,
            collections,
        })
    }

    /// A cart line. Lines are kept sorted by `id`, so index order is line-ID order.
    struct L<'a> {
        id: &'a str,
        product: Option<&'a str>,
        variant: &'a str,
        cols: Vec<&'a str>,
        tags: Vec<&'a str>,
        unit: i64,
        qty: i64,
    }
    type Al = Vec<(usize, i64)>;

    fn has(r: &M, k: &str, x: &str) -> bool {
        at(r, k)
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == x))
    }
    fn excludes(r: &M, l: &L) -> bool {
        has(r, "excludedVariantIds", l.variant)
            || l.tags
                .iter()
                .any(|t| has(r, "excludedTags", t) || at(r, "excludedTag") == *t)
    }
    /// Largest remainders get the spare cents; line order breaks ties (kernel `allocate_amounts`).
    fn spread(amounts: &[(usize, i64)], total: i64, discount: i64) -> Al {
        if discount == 0 {
            return Vec::new();
        }
        let mut shares: Vec<(i64, i64)> = Vec::new();
        let mut remaining = discount;
        for &(_, a) in amounts {
            let numerator = i128::from(a) * i128::from(discount);
            let cents = (numerator / i128::from(total)) as i64;
            remaining -= cents;
            shares.push(((numerator % i128::from(total)) as i64, cents));
        }
        // The largest remainders (earliest line first on ties) get one spare cent each.
        for _ in 0..remaining {
            let mut best = 0;
            for (k, s) in shares.iter().enumerate() {
                if s.0 > shares[best].0 {
                    best = k;
                }
            }
            shares[best].0 = -1;
            shares[best].1 += 1;
        }
        amounts
            .iter()
            .zip(&shares)
            .filter(|(_, s)| s.1 > 0)
            .map(|(a, s)| (a.0, s.1))
            .collect()
    }
    fn paid(lines: &[L<'_>], used: &[i64], i: usize) -> i64 {
        lines[i].qty - used[i]
    }
    fn eligible(r: &M, lines: &[L<'_>], used: &[i64]) -> i64 {
        let mut total = 0;
        for (i, l) in lines.iter().enumerate() {
            if !excludes(r, l) {
                total += paid(lines, used, i) * l.unit;
            }
        }
        total
    }

    /// Distinct-variant percentage bundle: the cheapest unit of every variant per complete set.
    fn percent_bundle(r: &M, lines: &[L<'_>], used: &[i64]) -> Option<Al> {
        let mut sets = r
            .get("maxUsesPerOrder")
            .and_then(Value::as_i64)
            .unwrap_or(SAFE);
        let mut groups = Vec::new();
        for want in at(r, "variantIds").as_array()? {
            let mut group: Vec<usize> = (0..lines.len())
                .filter(|&i| lines[i].variant == want && !excludes(r, &lines[i]))
                .collect();
            isort(&mut group, |a, b| lines[*a].unit.cmp(&lines[*b].unit));
            // Saturate at `sets`: zero-price lines of `SAFE` units must not overflow the sum.
            let units = group.iter().fold(0_i64, |acc, &i| {
                acc.saturating_add(paid(lines, used, i)).min(sets)
            });
            sets = sets.min(units);
            groups.push(group);
        }
        let mut taken = vec![0_i64; lines.len()];
        for group in groups {
            let mut need = sets;
            for i in group {
                taken[i] = paid(lines, used, i).min(need);
                need -= taken[i];
            }
        }
        let mut picked: Al = Vec::new();
        let mut amount = 0;
        for (i, line) in lines.iter().enumerate() {
            if taken[i] > 0 {
                picked.push((i, taken[i] * line.unit));
                amount += taken[i] * line.unit;
            }
        }
        if sets == 0 || amount == 0 {
            return Some(Vec::new());
        }
        let discount = percentage(amount, pct(at(r, "discountPercent"))?);
        Some(spread(&picked, amount, discount))
    }

    fn owned(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }
    fn int_of(r: &M, k: &str) -> Option<i64> {
        r.get(k).and_then(Value::as_i64)
    }
    fn text_of(r: &M, k: &str) -> Option<String> {
        text(r, k).map(str::to_owned)
    }
    fn filter_of(r: &M, k: &str) -> KFilter {
        let f = r.get(k).and_then(Value::as_object);
        KFilter {
            required_tag: f.and_then(|f| text_of(f, "requiredTag")),
            required_collection_id: f.and_then(|f| text_of(f, "requiredCollectionId")),
            product_ids: f
                .filter(|f| f.contains_key("productIds"))
                .map(|f| strs(f, "productIds")),
        }
    }
    /// The validated manifest rule as the shared evaluator's typed rule. Fractional spend
    /// percentages become exact cent amounts here and BXGY discounts the kernel picks at 100%.
    fn kernel_rule(r: &M, lines: &[L<'_>], used: &[i64]) -> Option<KRule> {
        let kind = text(r, "type")?;
        let mut rule = KRule {
            currency_code: text_of(r, "currencyCode")?,
            kind: kind.to_owned(),
            required_tag: text_of(r, "requiredTag"),
            excluded_tag: text_of(r, "excludedTag"),
            excluded_tags: strs(r, "excludedTags"),
            excluded_variant_ids: strs(r, "excludedVariantIds"),
            required_collection_id: text_of(r, "requiredCollectionId"),
            threshold_cents: int_of(r, "thresholdCents"),
            buy_quantity: int_of(r, "buyQuantity"),
            get_quantity: int_of(r, "getQuantity"),
            quantity: int_of(r, "quantity"),
            fixed_price_cents: int_of(r, "fixedPriceCents"),
            buy_filter: filter_of(r, "buyFilter"),
            get_filter: filter_of(r, "getFilter"),
            max_uses_per_order: int_of(r, "maxUsesPerOrder"),
            product_ids: r.contains_key("productIds").then(|| strs(r, "productIds")),
            ..KRule::default()
        };
        match kind {
            "free_gwp" => {
                let mut custom_attributes = Vec::new();
                for a in at(r, "customAttributes").as_array()? {
                    let a = a.as_object()?;
                    custom_attributes.push(KAttribute {
                        key: text_of(a, "key")?,
                        value: text_of(a, "value")?,
                    });
                }
                rule.gift = Some(KGift {
                    variant_id: text_of(r, "giftVariantId")?,
                    quantity: int_of(r, "quantity")?,
                    custom_attributes,
                });
            }
            "bxgy" => rule.percent_off = Some(100),
            "quantity_break" => {
                rule.scope = match text(r, "scope")? {
                    "per_product" => Scope::PerProduct,
                    "mix_and_match" => Scope::MixAndMatch,
                    _ => Scope::PerVariant,
                };
                let mut tiers = Vec::new();
                for t in at(r, "tiers").as_array()? {
                    let t = t.as_object()?;
                    tiers.push(KTier {
                        min_quantity: int_of(t, "minQuantity"),
                        percent_off: int_of(t, "percentOff"),
                        fixed_cents_off: int_of(t, "fixedCentsOff"),
                        fixed_unit_price_cents: int_of(t, "fixedUnitPriceCents"),
                        ..KTier::default()
                    });
                }
                rule.tiers = Some(tiers);
            }
            "tiered_spend" => {
                let total = eligible(r, lines, used);
                let mut tiers = Vec::new();
                for t in at(r, "tiers").as_array()? {
                    let t = t.as_object()?;
                    let off = match t.get("discountPercent") {
                        Some(p) => percentage(total, pct(p)?),
                        None => int_of(t, "discountCents")?,
                    };
                    tiers.push(KTier {
                        threshold_cents: int_of(t, "thresholdCents"),
                        fixed_cents_off: Some(off),
                        ..KTier::default()
                    });
                }
                rule.tiers = Some(tiers);
            }
            _ => {}
        }
        Some(rule)
    }

    /// One rule against the paid lines; `None` is a kernel input error (the run fails closed).
    /// Reuses the shared kernel; fractional percentages become exact cent amounts it allocates.
    fn kernel(r: &M, currency: &str, lines: &[L<'_>], used: &[i64]) -> Option<(bool, Al)> {
        let kind = text(r, "type")?;
        if text(r, "currencyCode")? != currency {
            return Some((false, Vec::new()));
        }
        if kind == "bundle" && r.contains_key("variantIds") {
            return Some((false, percent_bundle(r, lines, used)?));
        }
        let rule = kernel_rule(r, lines, used)?;
        let request = Request {
            cart: Cart {
                currency_code: currency.to_owned(),
                lines: lines
                    .iter()
                    .enumerate()
                    .map(|(i, l)| KLine {
                        line_id: l.id.to_owned(),
                        product_id: l.product.map(str::to_owned),
                        variant_id: l.variant.to_owned(),
                        collection_ids: owned(&l.cols),
                        tags: owned(&l.tags),
                        unit_price_cents: l.unit,
                        quantity: paid(lines, used, i),
                    })
                    .collect(),
            },
            discount: rule,
        };
        // The shared evaluator takes the typed request directly: no JSON text round trip.
        let out = crate::discounts::evaluate(request).ok()?;
        let mut al = Vec::new();
        for a in &out.allocations {
            let i = lines.iter().position(|l| a.line_id == l.id)?;
            al.push((i, a.discount_cents));
        }
        if kind == "bxgy" {
            // The kernel selected the discounted units at 100%; split the exact percentage.
            let total: i64 = al.iter().map(|a| a.1).sum();
            al = spread(
                &al,
                total,
                percentage(total, pct(at(r, "discountPercent"))?),
            );
        }
        Some((out.free_shipping_unlocked, al))
    }

    struct Res<'a> {
        shipping: Option<&'a str>,
        order_cents: i64,
        order_messages: Vec<&'a str>,
        /// Per line: cents awarded and the unique reward messages in award order.
        awarded: Vec<(i64, Vec<&'a str>)>,
    }

    fn add_message<'a>(messages: &mut Vec<&'a str>, message: &'a str) {
        if !messages.contains(&message) {
            messages.push(message);
        }
    }
    fn join(messages: &[&str]) -> String {
        let mut out = String::new();
        for (i, m) in messages.iter().enumerate() {
            if i > 0 {
                out.push_str(", ");
            }
            out.push_str(m);
        }
        out
    }

    /// Gift rules run first; units they fully discount never fund or absorb later rewards.
    fn evaluate<'a>(
        rules: &'a [M],
        currency: &str,
        lines: &[L<'_>],
        delivery: bool,
    ) -> Option<Res<'a>> {
        let n = lines.len();
        let mut consumed = vec![0_i64; n];
        let mut used = vec![0_i64; n];
        let mut res = Res {
            shipping: None,
            order_cents: 0,
            order_messages: Vec::new(),
            awarded: (0..n).map(|_| (0, Vec::new())).collect(),
        };
        for gifts_first in [true, false] {
            for r in rules {
                let k = text(r, "type")?;
                let gift = k == "free_gwp";
                let skipped = if delivery {
                    k != "free_shipping" && !gift
                } else {
                    k == "free_shipping"
                };
                if gift != gifts_first || !enabled(r) || skipped {
                    continue;
                }
                let message = if k == "tiered_spend" {
                    let total = eligible(r, lines, &consumed);
                    let mut label = text(r, "key");
                    for t in at(r, "tiers").as_array()? {
                        if t["thresholdCents"].as_i64()? <= total {
                            label = t["label"].as_str();
                        }
                    }
                    label
                } else {
                    text(r, "message")
                }
                .unwrap_or_default();
                let (ship, al) = kernel(r, currency, lines, &consumed)?;
                if k == "free_shipping" {
                    if ship && res.shipping.is_none() {
                        res.shipping = Some(text(r, "message").unwrap_or("Free shipping"));
                    }
                    continue;
                }
                let plain = ["excludedTag", "excludedTags", "excludedVariantIds"]
                    .iter()
                    .all(|k| {
                        at(r, k)
                            .as_array()
                            .map_or(r.get(*k).is_none(), Vec::is_empty)
                    });
                let order = !delivery
                    && k == "tiered_spend"
                    && text(r, "discountClass") == Some("order")
                    && plain;
                for (i, cents) in al {
                    let line = &lines[i];
                    if excludes(r, line) {
                        return None;
                    }
                    let cents = cents.min(line.qty * line.unit - used[i]);
                    if cents <= 0 {
                        continue;
                    }
                    if gift {
                        consumed[i] += cents / line.unit;
                    }
                    used[i] += cents;
                    if order {
                        res.order_cents += cents;
                        add_message(&mut res.order_messages, message);
                    } else {
                        res.awarded[i].0 += cents;
                        add_message(&mut res.awarded[i].1, message);
                    }
                }
            }
        }
        Some(res)
    }

    struct Decoded<'a> {
        manifest: Manifest,
        classes: Option<&'a [Value]>,
        currency: String,
        lines: Vec<L<'a>>,
        cart: &'a M,
    }

    fn decode(input: &mut Value, delivery: bool) -> Option<Decoded<'_>> {
        let config = input
            .get_mut("discount")?
            .get_mut("metafield")?
            .get_mut("jsonValue")?;
        let nested = config
            .as_object()
            .is_some_and(|c| c.contains_key("manifest"));
        let source = if nested {
            config.get_mut("manifest")?
        } else {
            config
        };
        let manifest = manifest(source)?;
        let input = &*input;
        let cart = input.get("cart")?.as_object()?;
        let discount = input.get("discount")?.as_object()?;
        let classes = match discount.get("discountClasses") {
            None | Some(Value::Null) => None,
            Some(c) => Some(c.as_array()?.as_slice()),
        };
        let subtotal = cart.get("cost")?.get("subtotalAmount")?;
        let currency = text(subtotal.as_object()?, "currencyCode")?.to_owned();
        money(subtotal, &currency)?;
        let mut total = 0_i128;
        let mut lines = Vec::new();
        for line in cart.get("lines")?.as_array()? {
            let line = line.as_object()?;
            let merchandise = line.get("merchandise")?.as_object()?;
            if merchandise.get("__typename")? != "ProductVariant" {
                return None;
            }
            let product = merchandise.get("product")?.as_object()?;
            let tags = pick(product, "hasTags", "tag", "hasTag", &manifest.tags)?;
            let cols = pick(
                product,
                "inCollections",
                "collectionId",
                "isMember",
                &manifest.collections,
            )?;
            let cost = line.get("cost")?.as_object()?;
            let mut qty = line
                .get("quantity")?
                .as_i64()
                .filter(|q| (0..=SAFE).contains(q))?;
            let mut unit = money(cost.get("amountPerQuantity")?, &currency)?;
            if let Some(total_amount) = cost.get("totalAmount").filter(|_| delivery) {
                // Delivery runs post line discounts: a $0 gift must never fund free shipping.
                unit = money(total_amount, &currency)?;
                qty = i64::from(qty > 0);
            }
            total += i128::from(qty) * i128::from(unit);
            if total > SAFE.into() || qty < 1 {
                return None;
            }
            fn id(s: Option<&str>) -> Option<&str> {
                s.filter(|s| !crate::blank(s))
            }
            lines.push(L {
                id: id(text(line, "id"))?,
                product: match product.get("id") {
                    None => None,
                    some => Some(id(some?.as_str())?),
                },
                variant: id(text(merchandise, "id"))?,
                cols,
                tags,
                unit,
                qty,
            });
        }
        isort(&mut lines, |a, b| utf16_cmp(a.id, b.id));
        if lines.windows(2).any(|w| w[0].id == w[1].id) {
            return None;
        }
        Some(Decoded {
            manifest,
            classes,
            currency,
            lines,
            cart,
        })
    }

    fn allowed(classes: Option<&[Value]>, class: &str) -> bool {
        classes.is_none_or(|l| l.iter().any(|x| x == class))
    }

    #[inline(never)]
    pub fn run(bytes: &[u8], delivery: bool) -> Option<String> {
        let mut input: Value = serde_json::from_slice(bytes).ok()?;
        normalize(&mut input);
        if delivery {
            delivery_run(&mut input)
        } else {
            lines_run(&mut input)
        }
    }

    fn lines_run(input: &mut Value) -> Option<String> {
        let d = decode(input, false)?;
        if !d.manifest.shopify {
            return None;
        }
        let res = evaluate(&d.manifest.rules, &d.currency, &d.lines, false)?;
        let mut operations = String::new();
        let mut candidates = String::new();
        for (l, (cents, message)) in d.lines.iter().zip(&res.awarded) {
            if *cents > 0 {
                let message = if message.is_empty() {
                    "Discount".into()
                } else {
                    join(message)
                };
                candidates += &format!(
                    r#"{{"message":{},"targets":[{{"cartLine":{{"id":{}}}}}],"value":{{"fixedAmount":{{"amount":"{}","appliesToEachItem":false}}}}}},"#,
                    quote(&message),
                    quote(l.id),
                    format_minor_units(*cents, &d.currency)?
                );
            }
        }
        if !candidates.is_empty() && allowed(d.classes, "PRODUCT") {
            chop(&mut candidates);
            operations += &format!(
                r#"{{"productDiscountsAdd":{{"selectionStrategy":"ALL","candidates":[{candidates}]}}}},"#
            );
        }
        if res.order_cents > 0 && allowed(d.classes, "ORDER") {
            operations += &format!(
                r#"{{"orderDiscountsAdd":{{"selectionStrategy":"FIRST","candidates":[{{"message":{},"targets":[{{"orderSubtotal":{{"excludedCartLineIds":[]}}}}],"value":{{"fixedAmount":{{"amount":"{}"}}}}}}]}}}},"#,
                quote(&join(&res.order_messages)),
                format_minor_units(res.order_cents, &d.currency)?
            );
        }
        chop(&mut operations);
        Some(format!(r#"{{"operations":[{operations}]}}"#))
    }

    fn delivery_run(input: &mut Value) -> Option<String> {
        let d = decode(input, true)?;
        if !d.manifest.shopify || !allowed(d.classes, "SHIPPING") {
            return None;
        }
        let message = evaluate(&d.manifest.rules, &d.currency, &d.lines, true)?.shipping?;
        let mut seen: Vec<&Value> = Vec::new();
        let mut targets = String::new();
        for g in at(d.cart, "deliveryGroups").as_array()? {
            let id = g.get("id")?;
            if id.as_str()?.chars().all(ws) || seen.contains(&id) {
                return None;
            }
            seen.push(id);
            targets += &format!(r#"{{"deliveryGroup":{{"id":{}}}}},"#, dump(id));
        }
        chop(&mut targets);
        if seen.is_empty() {
            return None;
        }
        Some(format!(
            r#"{{"operations":[{{"deliveryDiscountsAdd":{{"selectionStrategy":"ALL","candidates":[{{"message":{},"targets":[{targets}],"value":{{"percentage":{{"value":"100.0"}}}}}}]}}}}]}}"#,
            quote(message)
        ))
    }
}

/// `cart.lines.discounts.generate.run` (API 2026-10).
#[cfg(feature = "discounts")]
pub fn cart_lines_discounts_generate_run(input: &[u8]) -> String {
    discount::run(input, false).unwrap_or_else(|| EMPTY.into())
}

/// `cart.delivery-options.discounts.generate.run` (API 2026-10).
#[cfg(feature = "discounts")]
pub fn cart_delivery_options_discounts_generate_run(input: &[u8]) -> String {
    discount::run(input, true).unwrap_or_else(|| EMPTY.into())
}

#[cfg(feature = "cart-transform")]
mod transform {
    use super::*;
    use crate::cart_transform::{
        Attribute, Cart, Component, Line, Mix, Part, Pricing, Request, Rule, Tier,
    };

    const ORDER: &str = "type parentVariantId variantId merchandiseId title components mixAndMatch \
        discountPercent fixedBundlePriceCents maxBundlesPerOrder excludedTags excludedVariantIds \
        pricing productIds tags quantity weightBps fixedUnitPriceCents \
        percentOfEligibleSubtotalBps minCents maxCents tiers minSubtotalCents priceCents";

    /// Sorted unique `excludedTags` and mix-and-match `tags` the query must supply.
    fn collect_tags(rules: &[Value]) -> Vec<String> {
        let mut tags = Vec::new();
        for r in rules.iter().filter_map(Value::as_object) {
            match text(r, "type") {
                Some("line_update") => tags.extend(strs(r, "excludedTags")),
                Some("lines_merge") => {
                    if let Some(m) = r.get("mixAndMatch").and_then(Value::as_object) {
                        tags.extend(strs(m, "tags"));
                    }
                }
                _ => {}
            }
        }
        isort(&mut tags, |a, b| utf16_cmp(a, b));
        tags.dedup();
        tags
    }

    fn id(v: &Value) -> bool {
        v.as_str().is_some_and(is_id)
    }
    fn ids(v: &Value) -> bool {
        v.as_array().is_some_and(|a| a.iter().all(id))
    }
    fn int(v: &Value, min: i64, max: i64) -> bool {
        v.as_i64().is_some_and(|n| (min..=max).contains(&n))
    }
    /// Optional key: absent is fine, present must pass (an explicit `null` never does).
    fn opt(m: &M, k: &str, ok: impl Fn(&Value) -> bool) -> bool {
        m.get(k).is_none_or(ok)
    }
    fn strict(m: &M, allowed: &str, required: &str) -> bool {
        keys_ok(m, &[allowed], &required.split(' ').collect::<Vec<_>>())
    }
    fn object<'a>(v: &'a Value, allowed: &str, required: &str) -> Option<&'a M> {
        v.as_object().filter(|m| strict(m, allowed, required))
    }
    fn list(v: &Value) -> Option<&[Value]> {
        v.as_array().map(Vec::as_slice).filter(|a| !a.is_empty())
    }
    fn some(m: &M, k: &str) -> bool {
        m.get(k)
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
    }

    fn merge(r: &M) -> bool {
        let part = |v: &Value| {
            object(v, "variantId quantity", "variantId quantity")
                .is_some_and(|p| id(at(p, "variantId")) && int(at(p, "quantity"), 1, 2000))
        };
        let mix = |v: &Value| {
            object(v, "productIds tags quantity", "quantity").is_some_and(|m| {
                int(at(m, "quantity"), 1, 2000)
                    && opt(m, "productIds", ids)
                    && opt(m, "tags", ids)
                    && (some(m, "productIds") || some(m, "tags"))
            })
        };
        strict(
            r,
            "type parentVariantId title components mixAndMatch discountPercent \
             fixedBundlePriceCents maxBundlesPerOrder",
            "type parentVariantId title",
        ) && id(at(r, "parentVariantId"))
            && id(at(r, "title"))
            && r.contains_key("components") != r.contains_key("mixAndMatch")
            && opt(r, "components", |c| {
                list(c).is_some_and(|a| a.iter().all(part))
            })
            && opt(r, "mixAndMatch", mix)
            && opt(r, "discountPercent", |v| int(v, 0, 100))
            && opt(r, "fixedBundlePriceCents", |v| int(v, 0, SAFE))
            && !(r.contains_key("discountPercent") && r.contains_key("fixedBundlePriceCents"))
            && opt(r, "maxBundlesPerOrder", |v| int(v, 1, 2000))
    }

    fn expand(r: &M) -> bool {
        let Some(components) = list(at(r, "components")).filter(|a| a.len() <= 150) else {
            return false;
        };
        let mut weights = 0;
        let ok = components.iter().all(|c| {
            let weighted = c.as_object().is_some_and(|m| m.contains_key("weightBps"));
            let shape = if weighted {
                "merchandiseId quantity weightBps"
            } else {
                "merchandiseId quantity fixedUnitPriceCents"
            };
            let Some(c) = object(c, shape, shape) else {
                return false;
            };
            if weighted {
                // Range-check before accumulating so an i64::MAX weight cannot overflow the sum.
                match at(c, "weightBps")
                    .as_i64()
                    .filter(|w| (1..=10_000).contains(w))
                {
                    Some(w) => weights += w,
                    None => return false,
                }
            }
            id(at(c, "merchandiseId"))
                && int(at(c, "quantity"), 1, 2000)
                && if weighted {
                    int(at(c, "weightBps"), 1, 10_000)
                } else {
                    int(at(c, "fixedUnitPriceCents"), 0, SAFE)
                }
        });
        strict(
            r,
            "type parentVariantId components",
            "type parentVariantId components",
        ) && id(at(r, "parentVariantId"))
            && ok
            && (weights == 0 || weights == 10_000)
    }

    fn pricing(v: &Value) -> bool {
        if let Some(t) = object(v, "tiers", "tiers") {
            let mut last: Option<i64> = None;
            return list(at(t, "tiers")).is_some_and(|a| {
                a.iter().all(|t| {
                    let Some(t) = object(
                        t,
                        "minSubtotalCents priceCents",
                        "minSubtotalCents priceCents",
                    ) else {
                        return false;
                    };
                    let min = at(t, "minSubtotalCents").as_i64();
                    let ok = int(at(t, "minSubtotalCents"), 0, SAFE)
                        && int(at(t, "priceCents"), 0, SAFE)
                        && last < min;
                    last = min;
                    ok
                })
            });
        }
        object(
            v,
            "percentOfEligibleSubtotalBps minCents maxCents",
            "percentOfEligibleSubtotalBps",
        )
        .is_some_and(|p| {
            let bound = |k: &str, default| at(p, k).as_i64().unwrap_or(default);
            int(at(p, "percentOfEligibleSubtotalBps"), 0, 10_000)
                && opt(p, "minCents", |v| int(v, 0, SAFE))
                && opt(p, "maxCents", |v| int(v, 0, SAFE))
                && bound("minCents", 0) <= bound("maxCents", SAFE)
        })
    }

    fn update(r: &M) -> bool {
        strict(
            r,
            "type variantId excludedTags excludedVariantIds pricing",
            "type variantId pricing",
        ) && id(at(r, "variantId"))
            && opt(r, "excludedTags", ids)
            && opt(r, "excludedVariantIds", ids)
            && pricing(at(r, "pricing"))
    }

    /// The Zod `rule` union of `cart-transform.ts`, key for key.
    fn rules_ok(rules: &Value) -> bool {
        rules.as_array().is_some_and(|a| {
            a.iter().all(|r| {
                r.as_object().is_some_and(|r| match text(r, "type") {
                    Some("lines_merge") => merge(r),
                    Some("line_expand") => expand(r),
                    Some("line_update") => update(r),
                    _ => false,
                })
            })
        })
    }

    /// `parseCartTransformManifest`: strict schema, tag-variable check and SHA-256 digest.
    fn manifest(input: &Value) -> Option<(Value, Vec<String>, Option<String>)> {
        let parsed;
        let input = match input {
            Value::String(s) => {
                let mut value = serde_json::from_slice::<Value>(s.as_bytes()).ok()?;
                normalize(&mut value);
                parsed = value;
                &parsed
            }
            other => other,
        };
        let m = input.as_object()?;
        let required = ["rules", "schemaVersion", "tags", "digest"];
        if !keys_ok(
            m,
            &["rules currencyCode attributeKey schemaVersion tags digest"],
            &required,
        ) || at(m, "schemaVersion") != 1
            || !rules_ok(at(m, "rules"))
            || !ids(at(m, "tags"))
        {
            return None;
        }
        let valid_currency = |v: &Value| {
            v.as_str()
                .is_some_and(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()))
        };
        if !opt(m, "currencyCode", valid_currency) || !opt(m, "attributeKey", id) {
            return None;
        }
        let rules = at(m, "rules");
        let tags = strs(m, "tags");
        if tags != collect_tags(rules.as_array()?) {
            return None;
        }
        let mut body = String::from("{\"rules\":");
        canon(rules, ORDER, &mut body);
        for key in ["currencyCode", "attributeKey"] {
            if let Some(v) = m.get(key) {
                body += &format!(",\"{key}\":{}", dump(v));
            }
        }
        body += &format!(",\"schemaVersion\":1,\"tags\":{}}}", dump(at(m, "tags")));
        digest_ok(&body, at(m, "digest")).then(|| {
            (
                rules.clone(),
                tags,
                text(m, "currencyCode").map(str::to_owned),
            )
        })
    }

    fn uint(m: &M, k: &str) -> Option<u64> {
        m.get(k).and_then(Value::as_u64)
    }
    fn small(m: &M, k: &str) -> Option<u32> {
        uint(m, k).and_then(|n| u32::try_from(n).ok())
    }
    fn names(m: &M, k: &str) -> Vec<String> {
        strs(m, k)
    }
    fn owned(m: &M, k: &str) -> Option<String> {
        text(m, k).map(str::to_owned)
    }
    /// The validated manifest rules as the shared evaluator's typed rules.
    fn typed_rules(rules: &Value) -> Option<Vec<Rule>> {
        let mut out = Vec::new();
        for r in rules.as_array()? {
            let r = r.as_object()?;
            out.push(match text(r, "type")? {
                "lines_merge" => {
                    let mix = r.get("mixAndMatch").and_then(Value::as_object);
                    let mut components = None;
                    if let Some(list) = r.get("components").and_then(Value::as_array) {
                        let mut parts = Vec::new();
                        for p in list {
                            let p = p.as_object()?;
                            parts.push(Part {
                                variant_id: owned(p, "variantId")?,
                                quantity: small(p, "quantity")?,
                            });
                        }
                        components = Some(parts);
                    }
                    Rule::LinesMerge {
                        parent_variant_id: owned(r, "parentVariantId")?,
                        title: owned(r, "title")?,
                        components,
                        mix_and_match: mix.map(|m| Mix {
                            product_ids: names(m, "productIds"),
                            tags: names(m, "tags"),
                            quantity: small(m, "quantity").unwrap_or_default(),
                        }),
                        discount_percent: small(r, "discountPercent"),
                        fixed_bundle_price_cents: uint(r, "fixedBundlePriceCents"),
                        max_bundles_per_order: small(r, "maxBundlesPerOrder"),
                    }
                }
                "line_expand" => {
                    let mut components = Vec::new();
                    for c in at(r, "components").as_array()? {
                        let c = c.as_object()?;
                        components.push(Component {
                            merchandise_id: owned(c, "merchandiseId")?,
                            quantity: small(c, "quantity")?,
                            weight_bps: small(c, "weightBps"),
                            fixed_unit_price_cents: uint(c, "fixedUnitPriceCents"),
                        });
                    }
                    Rule::LineExpand {
                        parent_variant_id: owned(r, "parentVariantId")?,
                        components,
                    }
                }
                _ => {
                    let p = at(r, "pricing").as_object()?;
                    let mut tiers = None;
                    if let Some(list) = p.get("tiers").and_then(Value::as_array) {
                        let mut out = Vec::new();
                        for t in list {
                            let t = t.as_object()?;
                            out.push(Tier {
                                min_subtotal_cents: uint(t, "minSubtotalCents")?,
                                price_cents: uint(t, "priceCents")?,
                            });
                        }
                        tiers = Some(out);
                    }
                    Rule::LineUpdate {
                        variant_id: owned(r, "variantId")?,
                        pricing: Pricing {
                            percent_of_eligible_subtotal_bps: small(
                                p,
                                "percentOfEligibleSubtotalBps",
                            ),
                            min_cents: uint(p, "minCents"),
                            max_cents: uint(p, "maxCents"),
                            tiers,
                        },
                        excluded_tags: names(r, "excludedTags"),
                        excluded_variant_ids: names(r, "excludedVariantIds"),
                    }
                }
            });
        }
        Some(out)
    }

    pub fn run(input: &Value) -> Option<String> {
        let cart = input.get("cart")?.as_object()?;
        let config = input
            .get("cartTransform")?
            .get("metafield")?
            .get("jsonValue")?;
        let (rules, wanted, manifest_currency) = manifest(config)?;
        let raw = cart.get("lines")?.as_array()?;
        let currency = raw
            .first()?
            .get("cost")?
            .get("amountPerQuantity")?
            .get("currencyCode")?
            .as_str()?;
        let digits = currency_digits(currency)?;
        if manifest_currency.as_ref().is_some_and(|c| c != currency) {
            return None;
        }
        let mut lines = Vec::new();
        for line in raw {
            let line = line.as_object()?;
            let merchandise = line.get("merchandise")?.as_object()?;
            match merchandise.get("__typename")?.as_str()? {
                "CustomProduct" => continue,
                "ProductVariant" => {}
                _ => return None,
            }
            let product = merchandise.get("product")?.as_object()?;
            let tags = pick(product, "hasTags", "tag", "hasTag", &wanted)?;
            let mut attributes = Vec::new();
            let listed = match at(line, "attributes") {
                Value::Null => &[][..],
                Value::Array(a) => a.as_slice(),
                single => std::slice::from_ref(single),
            };
            for a in listed {
                let a = a.as_object()?;
                let key = a.get("key")?.as_str()?;
                // A missing `value` fails closed; an explicit `null` is an unset attribute.
                match a.get("value")? {
                    Value::Null => {}
                    Value::String(v) => attributes.push(Attribute {
                        key: key.to_owned(),
                        value: v.clone(),
                    }),
                    _ => return None,
                }
            }
            let cost = line.get("cost")?;
            let cents = |k: &str| {
                let m = cost.get(k)?.as_object()?;
                minor_units(text(m, "currencyCode")?, text(m, "amount")?, currency)
                    .and_then(|c| u64::try_from(c).ok())
            };
            let quantity = line
                .get("quantity")?
                .as_i64()
                .filter(|q| (1..=2_147_483_647).contains(q))?;
            let ids = [
                text(line, "id")?,
                text(merchandise, "id")?,
                text(product, "id")?,
            ];
            if !ids.iter().all(|id| is_id(id)) {
                return None;
            }
            lines.push(Line {
                line_id: ids[0].to_owned(),
                variant_id: ids[1].to_owned(),
                product_id: Some(ids[2].to_owned()),
                quantity: u32::try_from(quantity).ok()?,
                unit_price_cents: cents("amountPerQuantity")?,
                total_cents: Some(cents("totalAmount")?),
                tags: tags.iter().map(|t| (*t).to_owned()).collect(),
                attributes,
                has_selling_plan: !matches!(at(line, "sellingPlanAllocation"), Value::Null),
            });
        }
        let rules = typed_rules(&rules)?;
        // Minor-unit amounts without a manifest currency could be read in any presentment
        // currency (100 USD cents as 100 KRW), so such a manifest never transforms a cart.
        if manifest_currency.is_none() && crate::cart_transform::has_monetary_amounts(&rules) {
            return None;
        }
        let request = Request {
            cart: Cart {
                digits: Some(digits),
                lines,
            },
            rules,
        };
        // The shared evaluator takes the typed request directly: no JSON text round trip.
        let out = crate::cart_transform::evaluate(request).ok()?;
        Some(dump(&out))
    }
}

/// `cart.transform.run` (API 2026-10).
#[cfg(feature = "cart-transform")]
pub fn run_cart_transform(input: &[u8]) -> String {
    let value: Option<Value> = serde_json::from_slice(input).ok().map(|mut v: Value| {
        normalize(&mut v);
        v
    });
    value
        .and_then(|v| transform::run(&v))
        .unwrap_or_else(|| EMPTY.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Golden vectors produced by the TypeScript reference (`@archwayai/convert-functions-bridge`
    // compilers and the `extensions/shopify-*` functions).
    #[cfg(feature = "discounts")]
    const LINES_IN: &str = r#"{"discount":{"metafield":{"jsonValue":{"manifest":{"version":1,"target":"shopify_function","rules":[{"type":"tiered_spend","key":"t","currencyCode":"USD","discountClass":"order","tiers":[{"thresholdCents":1000,"rewardType":"percent_discount","discountPercent":12.5,"label":"Save"}]},{"type":"free_shipping","key":"s","currencyCode":"USD","thresholdCents":1000}],"digest":"3df5a5e77ee96395189ebf5a232a71b2effb770f92f0610ebebfb762dfa7fe4c"},"tags":[],"collectionIds":[]}}},"cart":{"cost":{"subtotalAmount":{"amount":"30.00","currencyCode":"USD"}},"deliveryGroups":[{"id":"g"}],"lines":[{"id":"l1","quantity":3,"cost":{"amountPerQuantity":{"amount":"10.00","currencyCode":"USD"}},"merchandise":{"__typename":"ProductVariant","id":"v1","product":{"id":"p1","hasTags":[],"inCollections":[]}}}]}}"#;
    #[cfg(feature = "discounts")]
    const LINES_OUT: &str = r#"{"operations":[{"orderDiscountsAdd":{"selectionStrategy":"FIRST","candidates":[{"message":"Save","targets":[{"orderSubtotal":{"excludedCartLineIds":[]}}],"value":{"fixedAmount":{"amount":"3.75"}}}]}}]}"#;
    #[cfg(feature = "discounts")]
    const DELIVERY_OUT: &str = r#"{"operations":[{"deliveryDiscountsAdd":{"selectionStrategy":"ALL","candidates":[{"message":"Free shipping","targets":[{"deliveryGroup":{"id":"g"}}],"value":{"percentage":{"value":"100.0"}}}]}}]}"#;
    #[cfg(feature = "cart-transform")]
    const TRANSFORM_IN: &str = r#"{"cart":{"lines":[{"id":"L1","quantity":1,"cost":{"amountPerQuantity":{"amount":"8.00","currencyCode":"USD"},"totalAmount":{"amount":"8.00","currencyCode":"USD"}},"merchandise":{"__typename":"ProductVariant","id":"prot","product":{"id":"p","hasTags":[]}}},{"id":"L2","quantity":1,"cost":{"amountPerQuantity":{"amount":"100.20","currencyCode":"USD"},"totalAmount":{"amount":"100.20","currencyCode":"USD"}},"merchandise":{"__typename":"ProductVariant","id":"item","product":{"id":"q","hasTags":[]}}}]},"cartTransform":{"metafield":{"jsonValue":{"rules":[{"type":"line_update","variantId":"prot","pricing":{"percentOfEligibleSubtotalBps":250}}],"schemaVersion":1,"tags":[],"digest":"503af4c68b3e3936a475fe6cd2fb93e16e047413074aa537aa87b332bdb84fcd"}}}}"#;
    #[cfg(feature = "cart-transform")]
    const TRANSFORM_OUT: &str = r#"{"operations":[{"lineUpdate":{"cartLineId":"L1","price":{"adjustment":{"fixedPricePerUnit":{"amount":"2.51"}}}}}]}"#;
    const EMPTY_OPERATIONS: &str = r#"{"operations":[]}"#;

    #[test]
    fn sha256_matches_the_fips_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        let million = vec![b'a'; 1_000_000];
        assert_eq!(
            sha256_hex(&million),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn currency_digits_follow_iso_4217() {
        for code in [
            "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX",
        ] {
            assert_eq!(currency_digits(code), Some(0), "{code}");
        }
        for code in ["UYI", "VND", "VUV", "XAF", "XOF", "XPF"] {
            assert_eq!(currency_digits(code), Some(0), "{code}");
        }
        for code in ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"] {
            assert_eq!(currency_digits(code), Some(3), "{code}");
        }
        assert_eq!(currency_digits("CLF"), Some(4));
        assert_eq!(currency_digits("UYW"), Some(4));
        for code in ["USD", "EUR", "GBP", "CAD", "AUD"] {
            assert_eq!(currency_digits(code), Some(2), "{code}");
        }
        // ICU display rounding says 0 for these; the ISO-4217 exponent is 2.
        for code in ["IDR", "HUF", "COP", "AFN", "ALL"] {
            assert_eq!(currency_digits(code), Some(2), "{code}");
        }
        assert_eq!(CURRENCIES.len() / 3, 165);
        assert_eq!(DIGITS.len(), 165);
        for code in ["", "usd", "US", "USDX", "ZZZ", "XXX"] {
            assert_eq!(currency_digits(code), None, "{code}");
        }
    }

    #[test]
    fn money_round_trips_exact_minor_units() {
        assert_eq!(minor_units("USD", "10.00", "USD"), Some(1000));
        assert_eq!(minor_units("USD", "10", "USD"), Some(1000));
        assert_eq!(minor_units("USD", "10.5", "USD"), Some(1050));
        assert_eq!(minor_units("USD", "10.000", "USD"), Some(1000));
        assert_eq!(minor_units("JPY", "500", "JPY"), Some(500));
        assert_eq!(minor_units("KWD", "1.250", "KWD"), Some(1250));
        assert_eq!(minor_units("CLF", "1.2345", "CLF"), Some(12345));
        assert_eq!(format_minor_units(1000, "USD").as_deref(), Some("10.00"));
        assert_eq!(format_minor_units(5, "USD").as_deref(), Some("0.05"));
        assert_eq!(format_minor_units(500, "JPY").as_deref(), Some("500"));
        assert_eq!(format_minor_units(1250, "KWD").as_deref(), Some("1.250"));
        assert_eq!(format_minor_units(12345, "CLF").as_deref(), Some("1.2345"));
    }

    #[test]
    fn money_rejects_unsafe_amounts() {
        for amount in [
            "", ".5", "1.", "-1", "+1", "1e3", "1,5", "10.001", "0x10", " 1", "1 ",
        ] {
            assert_eq!(minor_units("USD", amount, "USD"), None, "{amount:?}");
        }
        assert_eq!(minor_units("JPY", "1.5", "JPY"), None);
        assert_eq!(minor_units("USD", "10.00", "CAD"), None);
        assert_eq!(minor_units("USD", "10.00", "ZZZ"), None);
        assert_eq!(minor_units("USD", "90071992547409.92", "USD"), None);
        assert_eq!(format_minor_units(-1, "USD"), None);
        assert_eq!(format_minor_units(1, "ZZZ"), None);
        assert_eq!(format_minor_units(SAFE + 1, "USD"), None);
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn discounts_match_the_typescript_reference() {
        assert_eq!(
            cart_lines_discounts_generate_run(LINES_IN.as_bytes()),
            LINES_OUT
        );
        assert_eq!(
            cart_delivery_options_discounts_generate_run(LINES_IN.as_bytes()),
            DELIVERY_OUT
        );
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn discounts_reject_any_tampering() {
        let tampered = [
            LINES_IN.replace("3df5a5e7", "0df5a5e7"),
            LINES_IN.replace(
                "\"target\":\"shopify_function\"",
                "\"target\":\"commerce_wasm\"",
            ),
            LINES_IN.replace("\"thresholdCents\":1000}]", "\"thresholdCents\":999}]"),
            LINES_IN.replace("\"version\":1", "\"version\":2"),
            LINES_IN.replace("\"label\":\"Save\"", "\"label\":\"Free\""),
            LINES_IN.replace("\"quantity\":3", "\"quantity\":-3"),
            LINES_IN.replace("\"amount\":\"10.00\"", "\"amount\":\"10.001\""),
            LINES_IN.replace("\"id\":\"v1\"", "\"id\":\"\""),
        ];
        for input in &tampered {
            assert_eq!(
                cart_lines_discounts_generate_run(input.as_bytes()),
                EMPTY_OPERATIONS
            );
            assert_eq!(
                cart_delivery_options_discounts_generate_run(input.as_bytes()),
                EMPTY_OPERATIONS
            );
        }
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn discounts_ignore_key_order_and_respect_discount_classes() {
        let mut input: Value = serde_json::from_str(LINES_IN).expect("fixture");
        let manifest = input["discount"]["metafield"]["jsonValue"]["manifest"].take();
        let reversed: Vec<(String, Value)> = manifest
            .as_object()
            .expect("manifest")
            .clone()
            .into_iter()
            .rev()
            .collect();
        input["discount"]["metafield"]["jsonValue"]["manifest"] =
            Value::Object(reversed.into_iter().collect());
        input["discount"]["discountClasses"] = serde_json::json!(["SHIPPING"]);
        let text = input.to_string();
        assert_eq!(
            cart_lines_discounts_generate_run(text.as_bytes()),
            EMPTY_OPERATIONS
        );
        assert_eq!(
            cart_delivery_options_discounts_generate_run(text.as_bytes()),
            DELIVERY_OUT
        );
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn cart_transform_matches_the_typescript_reference() {
        assert_eq!(run_cart_transform(TRANSFORM_IN.as_bytes()), TRANSFORM_OUT);
        let reordered = TRANSFORM_IN.replace(
            "\"schemaVersion\":1,\"tags\":[]",
            "\"tags\":[],\"schemaVersion\":1",
        );
        assert_eq!(run_cart_transform(reordered.as_bytes()), TRANSFORM_OUT);
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn cart_transform_rejects_any_tampering() {
        let tampered = [
            TRANSFORM_IN.replace("503af4c6", "003af4c6"),
            TRANSFORM_IN.replace(
                "\"percentOfEligibleSubtotalBps\":250",
                "\"percentOfEligibleSubtotalBps\":251",
            ),
            TRANSFORM_IN.replace("\"schemaVersion\":1", "\"schemaVersion\":2"),
            TRANSFORM_IN.replace("\"tags\":[]", "\"tags\":[\"x\"]"),
            TRANSFORM_IN.replace("\"amount\":\"8.00\"", "\"amount\":\"8.001\""),
        ];
        for input in &tampered {
            assert_eq!(run_cart_transform(input.as_bytes()), EMPTY_OPERATIONS);
        }
    }

    #[cfg(feature = "discounts")]
    fn line_json(id: &str, variant: &str, price: &str, quantity: &str, currency: &str) -> String {
        format!(
            r#"{{"id":"{id}","quantity":{quantity},"cost":{{"amountPerQuantity":{{"amount":"{price}","currencyCode":"{currency}"}}}},"merchandise":{{"__typename":"ProductVariant","id":"{variant}","product":{{"id":"p-{variant}","hasTags":[],"inCollections":[]}}}}}}"#
        )
    }

    /// The digest covers `signed`; the input carries `shown`, so raw spellings such as `10.0`
    /// can differ from the canonical JavaScript text.
    #[cfg(feature = "discounts")]
    fn discount_input_raw(signed: &str, shown: &str, lines: &[String], currency: &str) -> String {
        let body = format!(r#"{{"version":1,"target":"shopify_function","rules":[{signed}]}}"#);
        let digest = sha256_hex(body.as_bytes());
        let manifest = format!(
            r#"{{"version":1,"target":"shopify_function","rules":[{shown}],"digest":"{digest}"}}"#
        );
        format!(
            r#"{{"discount":{{"metafield":{{"jsonValue":{{"manifest":{manifest}}}}}}},"cart":{{"cost":{{"subtotalAmount":{{"amount":"100.00","currencyCode":"{currency}"}}}},"deliveryGroups":[{{"id":"g"}}],"lines":[{}]}}}}"#,
            lines.join(",")
        )
    }

    #[cfg(feature = "discounts")]
    fn discount_input(rules: &str, lines: &[(&str, &str, &str, u32)]) -> String {
        let lines: Vec<String> = lines
            .iter()
            .map(|(id, variant, price, quantity)| {
                line_json(id, variant, price, &quantity.to_string(), "USD")
            })
            .collect();
        discount_input_raw(rules, rules, &lines, "USD")
    }

    #[cfg(feature = "discounts")]
    fn award(id: &str, amount: &str) -> String {
        format!(
            r#"{{"message":"Set","targets":[{{"cartLine":{{"id":"{id}"}}}}],"value":{{"fixedAmount":{{"amount":"{amount}","appliesToEachItem":false}}}}}}"#
        )
    }

    /// A `variantIds` bundle; `mid` and `tail` keep the keys in schema order for the digest.
    #[cfg(feature = "discounts")]
    fn set(mid: &str, percent: &str, tail: &str) -> String {
        format!(
            r#"{{"type":"bundle","key":"set","message":"Set","currencyCode":"USD",{mid}"variantIds":["v1","v2"],"discountPercent":{percent}{tail}}}"#
        )
    }

    #[cfg(feature = "discounts")]
    fn run_lines(rules: &str, cart: &[(&str, &str, &str, u32)]) -> String {
        cart_lines_discounts_generate_run(discount_input(rules, cart).as_bytes())
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn variant_bundles_discount_the_cheapest_unit_of_every_variant() {
        let cart = [
            ("a", "v1", "10.00", 1),
            ("b", "v1", "5.00", 2),
            ("c", "v2", "20.00", 1),
        ];
        let expected = format!(
            r#"{{"operations":[{{"productDiscountsAdd":{{"selectionStrategy":"ALL","candidates":[{},{}]}}}}]}}"#,
            award("b", "0.50"),
            award("c", "2.00")
        );
        assert_eq!(run_lines(&set("", "10", ""), &cart), expected);
        let capped = set("", "12.5", r#","maxUsesPerOrder":1"#);
        let expected = format!(
            r#"{{"operations":[{{"productDiscountsAdd":{{"selectionStrategy":"ALL","candidates":[{},{}]}}}}]}}"#,
            award("b", "0.63"),
            award("c", "2.50")
        );
        assert_eq!(run_lines(&capped, &cart), expected);
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn variant_bundles_decline_without_every_variant_or_on_exclusion() {
        let only_first = [("a", "v1", "10.00", 3)];
        assert_eq!(run_lines(&set("", "10", ""), &only_first), EMPTY_OPERATIONS);
        let both = [("a", "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
        assert_ne!(run_lines(&set("", "10", ""), &both), EMPTY_OPERATIONS);
        let excluded = set(r#""excludedVariantIds":["v2"],"#, "10", "");
        assert_eq!(run_lines(&excluded, &both), EMPTY_OPERATIONS);
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn manifest_validation_is_strict_per_rule_type() {
        let cart = [("a", "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
        let spend = |head: &str, mid: &str| {
            format!(
                r#"{{"type":"tiered_spend","key":"t",{head}"currencyCode":"USD",{mid}"tiers":[{{"thresholdCents":1000,"rewardType":"fixed_discount","discountCents":100,"label":"Save"}}]}}"#
            )
        };
        let shipping = |head: &str, tail: &str| {
            format!(
                r#"{{"type":"free_shipping","key":"s",{head}"currencyCode":"USD","thresholdCents":1000{tail}}}"#
            )
        };
        assert_ne!(run_lines(&spend("", ""), &cart), EMPTY_OPERATIONS);
        for rule in [
            spend(r#""message":"Hi","#, ""),
            spend("", r#""combinesWith":{"x":true},"#),
            spend("", r#""discountClass":"shipping","#),
        ] {
            assert_eq!(run_lines(&rule, &cart), EMPTY_OPERATIONS, "{rule}");
        }
        let unknown = spend("", "").replace(r#""key":"t""#, r#""aaa":1,"key":"t""#);
        assert_eq!(run_lines(&unknown, &cart), EMPTY_OPERATIONS);
        let ok = format!("{},{}", spend("", ""), shipping(r#""message":"Ship","#, ""));
        assert_ne!(run_lines(&ok, &cart), EMPTY_OPERATIONS);
        let gift = shipping("", r#","giftVariantId":"g""#);
        assert_eq!(
            run_lines(&format!("{},{gift}", spend("", "")), &cart),
            EMPTY_OPERATIONS
        );
        for rule in [
            set("", "10", "").replace("\"v2\"", "\"v1\""),
            set(r#""quantity":2,"#, "10", ""),
            set("", "10", "").replace("\"USD\"", "\"usd\""),
            set("", "10", "").replace("\"v2\"", "\" v2\""),
            set("", "10.0000001", ""),
            set("", "10", r#","maxUsesPerOrder":0"#),
        ] {
            assert_eq!(run_lines(&rule, &cart), EMPTY_OPERATIONS, "{rule}");
        }
    }

    #[cfg(feature = "cart-transform")]
    fn signed_transform(extra: &str, attributes: &str) -> String {
        let rules = r#"[{"type":"line_update","variantId":"prot","pricing":{"percentOfEligibleSubtotalBps":250}}]"#;
        let body = format!(r#"{{"rules":{rules}{extra},"schemaVersion":1,"tags":[]}}"#);
        let digest = sha256_hex(body.as_bytes());
        let config = format!(
            r#"{{"rules":{rules}{extra},"schemaVersion":1,"tags":[],"digest":"{digest}"}}"#
        );
        let start = TRANSFORM_IN.find(r#""cartTransform""#).expect("fixture");
        let head = TRANSFORM_IN[..start].replace(
            r#""id":"L1","quantity":1"#,
            &format!(r#""id":"L1","attributes":{attributes},"quantity":1"#),
        );
        format!(r#"{head}"cartTransform":{{"metafield":{{"jsonValue":{config}}}}}}}"#)
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn cart_transform_validates_optional_fields_and_attributes() {
        let good = signed_transform("", r#"[{"key":"k","value":"v"},{"key":"n","value":null}]"#);
        assert_eq!(run_cart_transform(good.as_bytes()), TRANSFORM_OUT);
        for attributes in [
            "123",
            "true",
            r#"["x"]"#,
            r#"[{"value":"v"}]"#,
            r#"[{"key":"k","value":1}]"#,
        ] {
            let input = signed_transform("", attributes);
            assert_eq!(
                run_cart_transform(input.as_bytes()),
                EMPTY_OPERATIONS,
                "{attributes}"
            );
        }
        for extra in [
            r#","currencyCode":"usd""#,
            r#","attributeKey":" k""#,
            r#","attributeKey":"""#,
        ] {
            let input = signed_transform(extra, "null");
            assert_eq!(
                run_cart_transform(input.as_bytes()),
                EMPTY_OPERATIONS,
                "{extra}"
            );
        }
        let valid = signed_transform(r#","currencyCode":"USD","attributeKey":"bundle""#, "null");
        assert_eq!(run_cart_transform(valid.as_bytes()), TRANSFORM_OUT);
    }

    #[test]
    fn canonical_numbers_follow_javascript_formatting() {
        for (text, expected) in [
            ("0.000001", "0.000001"),
            ("0.000009", "0.000009"),
            ("0.00001", "0.00001"),
        ] {
            let mut out = String::new();
            canon(&serde_json::from_str(text).expect("number"), "", &mut out);
            assert_eq!(out, expected);
        }
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn six_decimal_percentages_parse_exactly() {
        for micro in (1..=100_000_000_i64)
            .step_by(7919)
            .chain([1, 100_000_000, 33_333_333])
        {
            let text = format!("{}.{:06}", micro / 1_000_000, micro % 1_000_000);
            let text = text.trim_end_matches('0').trim_end_matches('.');
            let v: Value = serde_json::from_str(text).expect("number");
            assert_eq!(pct(&v), Some(micro), "{text}");
        }
    }

    #[test]
    fn every_endpoint_fails_closed_on_unreadable_input() {
        let inputs: [&[u8]; 7] = [
            b"",
            b"{",
            b"null",
            b"[]",
            b"{\"cart\":1}",
            &[0xff, 0xfe],
            b"{} trailing",
        ];
        for input in inputs {
            #[cfg(feature = "discounts")]
            {
                assert_eq!(cart_lines_discounts_generate_run(input), EMPTY_OPERATIONS);
                assert_eq!(
                    cart_delivery_options_discounts_generate_run(input),
                    EMPTY_OPERATIONS
                );
            }
            #[cfg(feature = "cart-transform")]
            assert_eq!(run_cart_transform(input), EMPTY_OPERATIONS);
        }
    }
    #[cfg(feature = "discounts")]
    fn spend_with(tier: &str) -> String {
        format!(
            r#"{{"type":"tiered_spend","key":"t","currencyCode":"USD","tiers":[{{"thresholdCents":1000,{tier}"label":"Save"}}]}}"#
        )
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn tiers_missing_their_reward_never_trap_either_endpoint() {
        let cart = [("a", "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
        let valid = spend_with(r#""rewardType":"fixed_discount","discountCents":100,"#);
        // Reward type declared, reward key absent: never index the missing key.
        for rule in [
            spend_with(r#""rewardType":"fixed_discount","#),
            spend_with(r#""rewardType":"percent_discount","#),
            spend_with(r#""rewardType":"fixed_discount","discountPercent":10,"#),
            spend_with(r#""rewardType":"percent_discount","discountCents":100,"#),
        ] {
            // A matching digest, then a tampered one: both fail closed.
            let good = discount_input(&rule, &cart);
            let bad = good.replace("\"digest\":\"", "\"digest\":\"0");
            for input in [good, bad] {
                assert_eq!(
                    cart_lines_discounts_generate_run(input.as_bytes()),
                    EMPTY_OPERATIONS,
                    "{rule}"
                );
                assert_eq!(
                    cart_delivery_options_discounts_generate_run(input.as_bytes()),
                    EMPTY_OPERATIONS,
                    "{rule}"
                );
            }
        }
        assert_ne!(run_lines(&valid, &cart), EMPTY_OPERATIONS);
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn equivalent_json_numbers_keep_valid_awards() {
        let cart = [("a", "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
        let lines: Vec<String> = [("a", "v1", "10.00"), ("c", "v2", "20.00")]
            .iter()
            .map(|(id, v, p)| line_json(id, v, p, "1", "USD"))
            .collect();
        let expected = run_lines(&set("", "10", ""), &cart);
        assert_ne!(expected, EMPTY_OPERATIONS);
        for (shown, signed, quantity) in [
            ("10.0", "10", "1"),
            ("10", "10", "1.0"),
            ("1e1", "10", "1"),
            ("10.00000", "10", "1"),
        ] {
            let lines: Vec<String> = lines
                .iter()
                .map(|l| l.replace(r#""quantity":1,"#, &format!(r#""quantity":{quantity},"#)))
                .collect();
            let input =
                discount_input_raw(&set("", signed, ""), &set("", shown, ""), &lines, "USD");
            assert_eq!(
                cart_lines_discounts_generate_run(input.as_bytes()),
                expected,
                "{shown} {quantity}"
            );
        }
        // `-0.0` is the integer 0 in JavaScript.
        let rule = |t: &str| {
            format!(
                r#"{{"type":"free_shipping","key":"s","currencyCode":"USD","thresholdCents":{t}}}"#
            )
        };
        let input = discount_input_raw(&rule("0"), &rule("-0.0"), &lines, "USD");
        assert_eq!(
            cart_delivery_options_discounts_generate_run(input.as_bytes()),
            DELIVERY_OUT
        );
        // A genuine fraction stays invalid.
        let input = discount_input_raw(&rule("0"), &rule("0.5"), &lines, "USD");
        assert_eq!(
            cart_delivery_options_discounts_generate_run(input.as_bytes()),
            EMPTY_OPERATIONS
        );
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn noncanonical_float_spellings_parse_to_the_same_percentage() {
        let lines: Vec<String> = [("a", "v1", "10.00"), ("c", "v2", "20.00")]
            .iter()
            .map(|(id, v, p)| line_json(id, v, p, "1", "USD"))
            .collect();
        let canonical = discount_input_raw(
            &set("", "10.000002", ""),
            &set("", "10.000002", ""),
            &lines,
            "USD",
        );
        let expected = cart_lines_discounts_generate_run(canonical.as_bytes());
        assert_ne!(expected, EMPTY_OPERATIONS);
        let spelled = discount_input_raw(
            &set("", "10.000002", ""),
            &set("", "10.00000200000000065", ""),
            &lines,
            "USD",
        );
        assert_eq!(
            cart_lines_discounts_generate_run(spelled.as_bytes()),
            expected
        );
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn unsafe_integers_never_pass_validation() {
        let cart = [("a", "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
        let tier = |min: &str| {
            format!(
                r#"{{"type":"quantity_break","key":"q","message":"Q","currencyCode":"USD","scope":"per_variant","tiers":[{{"minQuantity":{min},"percentOff":10}}]}}"#
            )
        };
        let paired = |min: &str| format!("{},{}", tier(min), set("", "10", ""));
        assert_ne!(run_lines(&paired("2"), &cart), EMPTY_OPERATIONS);
        assert_ne!(
            run_lines(&paired("9007199254740991"), &cart),
            EMPTY_OPERATIONS
        );
        assert_eq!(
            run_lines(&paired("9007199254740992"), &cart),
            EMPTY_OPERATIONS
        );
        for (field, rule) in [
            ("max", set("", "10", r#","maxUsesPerOrder":9007199254740992"#)),
            (
                "threshold",
                r#"{"type":"free_shipping","key":"s","currencyCode":"USD","thresholdCents":9007199254740992}"#.into(),
            ),
        ] {
            assert_eq!(run_lines(&rule, &cart), EMPTY_OPERATIONS, "{field}");
        }
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn malformed_filter_lists_and_blank_line_ids_fail_closed() {
        let cart = [("a", "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
        let input = discount_input(&set("", "10", ""), &cart);
        assert_ne!(
            cart_lines_discounts_generate_run(input.as_bytes()),
            EMPTY_OPERATIONS
        );
        for (from, to) in [
            (r#""hasTags":[]"#, r#""hasTags":{}"#),
            (r#""hasTags":[]"#, r#""hasTags":[null]"#),
            (r#""hasTags":[]"#, r#""hasTags":"x""#),
            (r#""inCollections":[]"#, r#""inCollections":123"#),
            (r#""inCollections":[]"#, r#""inCollections":{}"#),
        ] {
            let broken = input.replace(from, to);
            assert_eq!(
                cart_lines_discounts_generate_run(broken.as_bytes()),
                EMPTY_OPERATIONS,
                "{to}"
            );
        }
        for blank in [" ", "\t", "\u{feff}", "\u{a0}"] {
            let lines = [(blank, "v1", "10.00", 1), ("c", "v2", "20.00", 1)];
            assert_eq!(run_lines(&set("", "10", ""), &lines), EMPTY_OPERATIONS);
            let lines = [("a", blank, "10.00", 1), ("c", "v2", "20.00", 1)];
            assert_eq!(run_lines(&set("", "10", ""), &lines), EMPTY_OPERATIONS);
        }
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn zero_price_units_saturate_instead_of_overflowing() {
        let mut lines: Vec<String> = (0..1025)
            .map(|i| line_json(&format!("z{i:04}"), "v1", "0.00", "9007199254740991", "USD"))
            .collect();
        lines.push(line_json("b", "v2", "10.00", "1", "USD"));
        let rule = set("", "10", r#","maxUsesPerOrder":1"#);
        let input = discount_input_raw(&rule, &rule, &lines, "USD");
        let expected = format!(
            r#"{{"operations":[{{"productDiscountsAdd":{{"selectionStrategy":"ALL","candidates":[{}]}}}}]}}"#,
            award("b", "1.00")
        );
        assert_eq!(
            cart_lines_discounts_generate_run(input.as_bytes()),
            expected
        );
    }

    #[cfg(feature = "discounts")]
    #[test]
    fn free_shipping_uses_the_iso_exponent_not_icu_display_digits() {
        // ICU shows IDR without decimals, so "10" would be 10 minor units and miss 500.
        let rule =
            r#"{"type":"free_shipping","key":"s","currencyCode":"IDR","thresholdCents":500}"#;
        let lines = [line_json("a", "v1", "10", "1", "IDR")];
        let input = discount_input_raw(rule, rule, &lines, "IDR");
        assert_eq!(
            cart_delivery_options_discounts_generate_run(input.as_bytes()),
            DELIVERY_OUT
        );
    }

    #[cfg(feature = "cart-transform")]
    fn transform_with(rules: &str) -> String {
        transform_in(rules, Some("USD"), "USD")
    }

    /// A signed manifest (with an optional currency) against the fixture cart priced in `cart`.
    #[cfg(feature = "cart-transform")]
    fn transform_in(rules: &str, currency: Option<&str>, cart: &str) -> String {
        let currency = currency.map_or(String::new(), |c| format!(r#","currencyCode":"{c}""#));
        let body = format!(r#"{{"rules":{rules}{currency},"schemaVersion":1,"tags":[]}}"#);
        let digest = sha256_hex(body.as_bytes());
        let config = format!(
            r#"{{"rules":{rules}{currency},"schemaVersion":1,"tags":[],"digest":"{digest}"}}"#
        );
        let start = TRANSFORM_IN.find(r#""cartTransform""#).expect("fixture");
        // Whole amounts stay valid in zero-decimal currencies.
        let head = TRANSFORM_IN[..start]
            .replace(
                r#""currencyCode":"USD""#,
                &format!(r#""currencyCode":"{cart}""#),
            )
            .replace(r#""amount":"8.00""#, r#""amount":"8""#)
            .replace(r#""amount":"100.20""#, r#""amount":"100""#);
        format!(r#"{head}"cartTransform":{{"metafield":{{"jsonValue":{config}}}}}}}"#)
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn monetary_cart_transform_rules_require_the_cart_currency() {
        let monetary = [
            r#"[{"type":"lines_merge","parentVariantId":"p","title":"Pair","components":[{"variantId":"prot","quantity":1},{"variantId":"item","quantity":1}],"fixedBundlePriceCents":500}]"#,
            r#"[{"type":"line_expand","parentVariantId":"item","components":[{"merchandiseId":"a","quantity":1,"fixedUnitPriceCents":100},{"merchandiseId":"b","quantity":1,"weightBps":10000}]}]"#,
            r#"[{"type":"line_update","variantId":"prot","pricing":{"percentOfEligibleSubtotalBps":250,"minCents":1,"maxCents":900}}]"#,
            r#"[{"type":"line_update","variantId":"prot","pricing":{"tiers":[{"minSubtotalCents":0,"priceCents":100}]}}]"#,
        ];
        let operations = |input: String| run_cart_transform(input.as_bytes());
        for rules in monetary {
            assert_ne!(
                operations(transform_in(rules, Some("USD"), "USD")),
                EMPTY_OPERATIONS,
                "{rules}"
            );
            assert_eq!(
                operations(transform_in(rules, None, "USD")),
                EMPTY_OPERATIONS,
                "{rules}"
            );
            for cart in ["KRW", "VND", "JPY"] {
                assert_eq!(
                    operations(transform_in(rules, Some("USD"), cart)),
                    EMPTY_OPERATIONS,
                    "{rules} {cart}"
                );
                assert_eq!(
                    operations(transform_in(rules, None, cart)),
                    EMPTY_OPERATIONS,
                    "{rules} {cart}"
                );
            }
        }
        // Percentage-only rules are currency-invariant and need no manifest currency.
        let percent = r#"[{"type":"line_update","variantId":"prot","pricing":{"percentOfEligibleSubtotalBps":250}}]"#;
        for cart in ["USD", "KRW", "VND"] {
            assert_ne!(
                operations(transform_in(percent, None, cart)),
                EMPTY_OPERATIONS,
                "{cart}"
            );
        }
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn cart_transform_enforces_the_full_strict_schema() {
        let merge = |title: &str, tail: &str| {
            format!(
                r#"[{{"type":"lines_merge","parentVariantId":"p","title":"{title}","components":[{{"variantId":"prot","quantity":1}},{{"variantId":"item","quantity":1}}],"fixedBundlePriceCents":500{tail}}}]"#
            )
        };
        let operations = |rules: &str| run_cart_transform(transform_with(rules).as_bytes());
        assert_ne!(operations(&merge("Pair", "")), EMPTY_OPERATIONS);
        assert_ne!(
            operations(&merge("Pair", r#","maxBundlesPerOrder":2000"#)),
            EMPTY_OPERATIONS
        );
        for rules in [
            merge("Pair", r#","maxBundlesPerOrder":2001"#),
            merge("Pair", r#","maxBundlesPerOrder":0"#),
            merge("Pair", r#","maxBundlesPerOrder":null"#),
            merge(" Pair", ""),
            merge("Pair ", ""),
            merge("", ""),
            merge("Pair", "").replace(r#""quantity":1}"#, r#""quantity":2001}"#),
            merge("Pair", "").replace(
                r#""fixedBundlePriceCents":500"#,
                r#""discountPercent":10,"fixedBundlePriceCents":500"#,
            ),
            merge("Pair", "").replace(r#""variantId":"prot""#, r#""variantId":" prot""#),
            merge("Pair", "").replace(
                r#""fixedBundlePriceCents":500"#,
                r#""fixedBundlePriceCents":null"#,
            ),
            merge("Pair", "").replace(
                r#""title":"Pair","#,
                r#""title":"Pair","mixAndMatch":{"tags":["x"],"quantity":1},"#,
            ),
            merge("Pair", "").replace(r#""quantity":1}"#, r#""quantity":1,"extra":1}"#),
        ] {
            assert_eq!(operations(&rules), EMPTY_OPERATIONS, "{rules}");
        }
        let update = |pricing: &str| {
            format!(r#"[{{"type":"line_update","variantId":"prot","pricing":{pricing}}}]"#)
        };
        assert_ne!(
            operations(&update(
                r#"{"percentOfEligibleSubtotalBps":250,"minCents":1,"maxCents":9}"#
            )),
            EMPTY_OPERATIONS
        );
        for pricing in [
            r#"{"percentOfEligibleSubtotalBps":250,"minCents":null}"#,
            r#"{"percentOfEligibleSubtotalBps":250,"maxCents":null}"#,
            r#"{"percentOfEligibleSubtotalBps":250,"minCents":9,"maxCents":1}"#,
            r#"{"percentOfEligibleSubtotalBps":10001}"#,
            r#"{"tiers":[]}"#,
            r#"{"tiers":[{"minSubtotalCents":5,"priceCents":1},{"minSubtotalCents":5,"priceCents":2}]}"#,
            r#"{"tiers":[{"minSubtotalCents":0,"priceCents":9007199254740992}]}"#,
        ] {
            assert_eq!(operations(&update(pricing)), EMPTY_OPERATIONS, "{pricing}");
        }
        assert_ne!(
            operations(&update(
                r#"{"tiers":[{"minSubtotalCents":0,"priceCents":100},{"minSubtotalCents":5,"priceCents":2}]}"#
            )),
            EMPTY_OPERATIONS
        );
        let expand = |components: &str| {
            format!(
                r#"[{{"type":"line_expand","parentVariantId":"prot","components":{components}}}]"#
            )
        };
        assert_ne!(
            operations(&expand(
                r#"[{"merchandiseId":"a","quantity":1,"weightBps":10000}]"#
            )),
            EMPTY_OPERATIONS
        );
        for components in [
            r#"[{"merchandiseId":"a","quantity":1,"weightBps":5000}]"#,
            // Out-of-range weights are rejected before summing, so i64::MAX cannot overflow.
            r#"[{"merchandiseId":"a","quantity":1,"weightBps":1},{"merchandiseId":"b","quantity":1,"weightBps":9223372036854775807}]"#,
            r#"[]"#,
            r#"[{"merchandiseId":"a","quantity":1,"weightBps":10000,"fixedUnitPriceCents":1}]"#,
            r#"[{"merchandiseId":"a","quantity":1}]"#,
            r#"[{"merchandiseId":"a","quantity":1,"fixedUnitPriceCents":null}]"#,
        ] {
            assert_eq!(
                operations(&expand(components)),
                EMPTY_OPERATIONS,
                "{components}"
            );
        }
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn cart_transform_equivalent_numbers_and_malformed_data() {
        for (from, to) in [
            (
                r#""percentOfEligibleSubtotalBps":250"#,
                r#""percentOfEligibleSubtotalBps":250.0"#,
            ),
            (r#""schemaVersion":1"#, r#""schemaVersion":1.0"#),
            (r#""quantity":1,"cost""#, r#""quantity":1.0,"cost""#),
            (
                r#""percentOfEligibleSubtotalBps":250"#,
                r#""percentOfEligibleSubtotalBps":2.5e2"#,
            ),
        ] {
            let input = TRANSFORM_IN.replace(from, to);
            assert_ne!(input, TRANSFORM_IN, "{to}");
            assert_eq!(run_cart_transform(input.as_bytes()), TRANSFORM_OUT, "{to}");
        }
        let input = TRANSFORM_IN.replace(
            r#""percentOfEligibleSubtotalBps":250"#,
            r#""percentOfEligibleSubtotalBps":250.5"#,
        );
        assert_eq!(run_cart_transform(input.as_bytes()), EMPTY_OPERATIONS);
        for (from, to) in [
            (r#""hasTags":[]"#, r#""hasTags":{}"#),
            (r#""hasTags":[]"#, r#""hasTags":[1]"#),
        ] {
            let input = TRANSFORM_IN.replace(from, to);
            assert_eq!(
                run_cart_transform(input.as_bytes()),
                EMPTY_OPERATIONS,
                "{to}"
            );
        }
        for attributes in [r#"{"key":"k"}"#, r#"[{"key":"k"}]"#, r#"[{"value":"v"}]"#] {
            let input = signed_transform("", attributes);
            assert_eq!(
                run_cart_transform(input.as_bytes()),
                EMPTY_OPERATIONS,
                "{attributes}"
            );
        }
        let single = signed_transform("", r#"{"key":"k","value":"v"}"#);
        assert_eq!(run_cart_transform(single.as_bytes()), TRANSFORM_OUT);
    }

    #[cfg(feature = "cart-transform")]
    #[test]
    fn cart_transform_rejects_blank_and_unpaired_text() {
        // A supplementary-plane emoji is a valid scalar value; serde_json rejects lone surrogates.
        let emoji = signed_transform("", r#"[{"key":"k","value":"😀"}]"#);
        assert_eq!(run_cart_transform(emoji.as_bytes()), TRANSFORM_OUT);
        let lone = signed_transform("", r#"[{"key":"k","value":"\ud800"}]"#);
        assert_eq!(run_cart_transform(lone.as_bytes()), EMPTY_OPERATIONS);
    }
}
