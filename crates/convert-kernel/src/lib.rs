#[cfg(feature = "cart-transform")]
pub mod cart_transform;
#[cfg(feature = "discounts")]
pub mod discounts;
#[cfg(feature = "experiments")]
pub mod experiments;
#[cfg(feature = "experiments")]
pub mod lift_contract;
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
