//! Callers own input and returned buffers. Pass only live alloc pointers with
//! their original length and free each exactly once after copying the result.

#[cfg(any(feature = "rules", feature = "experiments"))]
use serde_json::{Value, json};

#[unsafe(no_mangle)]
pub extern "C" fn kernel_version() -> u64 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; len].into_boxed_slice()).cast()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    // SAFETY: the caller returns the exact boxed slice produced by this module.
    unsafe { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len))) }
}

#[cfg(any(feature = "rules", feature = "experiments"))]
fn response(result: Result<Value, String>) -> u64 {
    let result = result.unwrap_or_else(|error| json!({"error":error}));
    let bytes = serde_json::to_vec(&result)
        .expect("JSON value")
        .into_boxed_slice();
    let len = bytes.len() as u64;
    let ptr = Box::into_raw(bytes).cast::<u8>();
    ((ptr as u64) << 32) | len
}

#[cfg(any(feature = "rules", feature = "experiments"))]
macro_rules! endpoint {
    ($name:ident, $evaluate:path) => {
        endpoint!($name, |input| {
            let mut decoder = serde_json::Deserializer::from_slice(input);
            $evaluate(&mut decoder).and_then(|value| {
                decoder.end().map_err(|_| "invalid_json")?;
                Ok(value)
            })
        });
    };
    ($name:ident, |$bytes:ident| $evaluate:expr) => {
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn $name(ptr: *const u8, len: usize) -> u64 {
            let $bytes = if len == 0 {
                &[][..]
            } else if ptr.is_null() {
                return response(Err("invalid_pointer".into()));
            } else {
                // SAFETY: the host keeps this initialized input live during the call.
                unsafe { std::slice::from_raw_parts(ptr, len) }
            };
            response($evaluate)
        }
    };
}

// Shopify Function symbols fail closed: any unreadable input yields `{"operations":[]}`.
// The adapters return ready-made JSON text, so it is published without re-encoding.
fn raw(json: String) -> u64 {
    let bytes = json.into_bytes().into_boxed_slice();
    let len = bytes.len() as u64;
    let ptr = Box::into_raw(bytes).cast::<u8>();
    ((ptr as u64) << 32) | len
}

macro_rules! shopify_endpoint {
    ($name:ident, $run:path) => {
        #[allow(non_snake_case)]
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn $name(ptr: *const u8, len: usize) -> u64 {
            let input = if len == 0 || ptr.is_null() {
                &[][..]
            } else {
                // SAFETY: the host keeps this initialized input live during the call.
                unsafe { std::slice::from_raw_parts(ptr, len) }
            };
            raw($run(input))
        }
    };
}

#[cfg(feature = "rules")]
endpoint!(eval_ruleset_json, |input| crate::rules::evaluate_wasm(
    input
));
// The isolated Shopify Function builds call the evaluators directly and skip these JSON wrappers.
#[cfg(all(feature = "discounts", feature = "rules"))]
endpoint!(eval_discounts_json, crate::discounts::evaluate_discounts);
#[cfg(feature = "experiments")]
endpoint!(assign_bucket_json, crate::experiments::assign_bucket);
#[cfg(feature = "experiments")]
endpoint!(
    compute_lift_json,
    crate::experiments::compute_experiment_lift
);
#[cfg(all(feature = "cart-transform", feature = "rules"))]
endpoint!(
    eval_cart_transform_json,
    crate::cart_transform::evaluate_cart_transform
);
#[cfg(feature = "experiments")]
endpoint!(
    compute_sample_size_json,
    crate::experiments::compute_sample_size
);
#[cfg(feature = "experiments")]
endpoint!(
    compute_net_margin_lift_json,
    crate::net_margin::compute_net_margin_lift
);
#[cfg(feature = "discounts")]
shopify_endpoint!(
    cartLinesDiscountsGenerateRun,
    crate::shopify_abi::cart_lines_discounts_generate_run
);
#[cfg(feature = "discounts")]
shopify_endpoint!(
    cartDeliveryOptionsDiscountsGenerateRun,
    crate::shopify_abi::cart_delivery_options_discounts_generate_run
);
#[cfg(feature = "cart-transform")]
shopify_endpoint!(runCartTransform, crate::shopify_abi::run_cart_transform);
