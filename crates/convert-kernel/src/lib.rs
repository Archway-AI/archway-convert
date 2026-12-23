#[cfg(feature = "cart-transform")]
pub mod cart_transform;
#[cfg(feature = "discounts")]
pub mod discounts;
#[cfg(feature = "experiments")]
pub mod experiments;
#[cfg(feature = "experiments")]
pub mod lift_contract;
#[cfg(feature = "experiments")]
pub mod net_margin;
#[cfg(feature = "rules")]
pub mod rules;
#[cfg(any(feature = "discounts", feature = "cart-transform"))]
pub mod shopify_abi;

#[cfg(all(target_arch = "wasm32", target_os = "wasi"))]
mod wasi;
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod wasm;

// ECMAScript trim includes the BOM and excludes NEXT LINE.
fn blank(s: &str) -> bool {
    s.chars()
        .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

/// Controls, line and paragraph separators, and Unicode General_Category=Cf (bidi overrides,
/// zero-width joiners), matching the JS evaluator's `[\p{Cc}\p{Cf}  ]`.
#[cfg(any(feature = "rules", feature = "cart-transform"))]
fn unsafe_text_char(c: char) -> bool {
    c.is_control()
        || matches!(c as u32,
        0x2028 | 0x2029 |
        0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 |
        0x180e | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 |
        0x2066..=0x206f | 0xfeff | 0xfff9..=0xfffb | 0x110bd | 0x110cd |
        0x13430..=0x1343f | 0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a |
        0xe0001 | 0xe0020..=0xe007f)
}

#[cfg(any(
    feature = "discounts",
    feature = "experiments",
    feature = "cart-transform"
))]
fn input_error(error: serde_json::Error, fallback: &str) -> String {
    if error.is_data() {
        fallback.into()
    } else {
        "invalid_json".into()
    }
}

#[cfg(any(feature = "rules", feature = "discounts", feature = "cart-transform"))]
fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}
