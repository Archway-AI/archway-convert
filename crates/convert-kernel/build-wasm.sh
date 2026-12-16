#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
# Keep local Cargo paths out of panic locations so CI can compare exact bytes.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
cargo build --locked -p convert-kernel --target wasm32-unknown-unknown --release
mkdir -p packages/rules-engine/wasm
cp "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/convert_kernel.wasm" packages/rules-engine/wasm/
chmod 644 packages/rules-engine/wasm/convert_kernel.wasm
