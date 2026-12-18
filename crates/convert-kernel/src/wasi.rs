//! Shopify Function `wasm32-wasip1` entry points.
//!
//! Shopify's function runner instantiates the module with only
//! `wasi_snapshot_preview1`, then calls the target export as `() -> ()` without
//! `_initialize` or `_start`. Input arrives as JSON on fd 0 and output leaves as
//! JSON on fd 1. This module imports only `fd_read` and `fd_write` directly, so it
//! depends on no libc stdio state and no startup hook.

#[repr(C)]
struct Iovec {
    buf: *mut u8,
    len: usize,
}

#[repr(C)]
struct Ciovec {
    buf: *const u8,
    len: usize,
}

#[link(wasm_import_module = "wasi_snapshot_preview1")]
unsafe extern "C" {
    fn fd_read(fd: u32, iovs: *const Iovec, iovs_len: usize, nread: *mut usize) -> u32;
    fn fd_write(fd: u32, iovs: *const Ciovec, iovs_len: usize, nwritten: *mut usize) -> u32;
}

/// Shopify limits function input to 128-256 KiB; anything near this cap is hostile.
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const CHUNK_BYTES: usize = 8 * 1024;
const EMPTY: &str = r#"{"operations":[]}"#;

/// Reads fd 0 to EOF. Any error, impossible length or oversize input yields `None`.
fn read_stdin() -> Option<Vec<u8>> {
    let mut input = Vec::new();
    let mut chunk = [0_u8; CHUNK_BYTES];
    loop {
        let iov = Iovec {
            buf: chunk.as_mut_ptr(),
            len: chunk.len(),
        };
        let mut nread = 0_usize;
        // SAFETY: `iov` points at a live, writable buffer of `len` bytes and `nread`
        // is a valid out pointer for the duration of the call.
        let errno = unsafe { fd_read(0, &iov, 1, &mut nread) };
        if errno != 0 || nread > chunk.len() {
            return None;
        }
        if nread == 0 {
            return Some(input);
        }
        if input.len() + nread > MAX_INPUT_BYTES {
            return None;
        }
        input.extend_from_slice(&chunk[..nread]);
    }
}

/// Writes all of `bytes` to fd 1, stopping quietly on any error or stalled write.
fn write_stdout(bytes: &[u8]) {
    let mut remaining = bytes;
    while !remaining.is_empty() {
        let iov = Ciovec {
            buf: remaining.as_ptr(),
            len: remaining.len(),
        };
        let mut nwritten = 0_usize;
        // SAFETY: `iov` points at `len` initialized bytes and `nwritten` is a valid
        // out pointer for the duration of the call.
        let errno = unsafe { fd_write(1, &iov, 1, &mut nwritten) };
        if errno != 0 || nwritten == 0 || nwritten > remaining.len() {
            break;
        }
        remaining = &remaining[nwritten..];
    }
}

fn run_wasi(handler: fn(&[u8]) -> String) {
    let output = match read_stdin() {
        Some(input) => handler(&input),
        None => EMPTY.to_owned(),
    };
    write_stdout(output.as_bytes());
}

#[cfg(feature = "discounts")]
#[allow(non_snake_case)]
#[unsafe(no_mangle)]
pub extern "C" fn cartLinesDiscountsGenerateRun() {
    run_wasi(crate::shopify_abi::cart_lines_discounts_generate_run);
}

#[cfg(feature = "discounts")]
#[allow(non_snake_case)]
#[unsafe(no_mangle)]
pub extern "C" fn cartDeliveryOptionsDiscountsGenerateRun() {
    run_wasi(crate::shopify_abi::cart_delivery_options_discounts_generate_run);
}

#[cfg(feature = "cart-transform")]
#[allow(non_snake_case)]
#[unsafe(no_mangle)]
pub extern "C" fn runCartTransform() {
    run_wasi(crate::shopify_abi::run_cart_transform);
}
