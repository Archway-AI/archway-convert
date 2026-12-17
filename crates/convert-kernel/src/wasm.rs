//! Callers own input and returned buffers. Pass only live alloc pointers with
//! their original length and free each exactly once after copying the result.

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

fn response(result: Result<Value, String>) -> u64 {
    let result = result.unwrap_or_else(|error| json!({"error":error}));
    let bytes = serde_json::to_vec(&result)
        .expect("JSON value")
        .into_boxed_slice();
    let len = bytes.len() as u64;
    let ptr = Box::into_raw(bytes).cast::<u8>();
    ((ptr as u64) << 32) | len
}

macro_rules! endpoint {
    ($name:ident, $evaluate:path) => {
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn $name(ptr: *const u8, len: usize) -> u64 {
            let input = if len == 0 {
                &[][..]
            } else if ptr.is_null() {
                return response(Err("invalid_pointer".into()));
            } else {
                // SAFETY: the host keeps this initialized input live during the call.
                unsafe { std::slice::from_raw_parts(ptr, len) }
            };
            let mut decoder = serde_json::Deserializer::from_slice(input);
            let result = $evaluate(&mut decoder).and_then(|value| {
                decoder.end().map_err(|_| "invalid_json")?;
                Ok(value)
            });
            response(result)
        }
    };
}

#[cfg(feature = "rules")]
endpoint!(eval_ruleset_json, crate::rules::evaluate_ruleset);
#[cfg(feature = "discounts")]
endpoint!(eval_discounts_json, crate::discounts::evaluate_discounts);
#[cfg(feature = "experiments")]
endpoint!(assign_bucket_json, crate::experiments::assign_bucket);
#[cfg(feature = "experiments")]
endpoint!(
    compute_lift_json,
    crate::experiments::compute_experiment_lift
);
#[cfg(feature = "cart-transform")]
endpoint!(
    eval_cart_transform_json,
    crate::cart_transform::evaluate_cart_transform
);
#[cfg(feature = "experiments")]
endpoint!(
    compute_sample_size_json,
    crate::experiments::compute_sample_size
);
