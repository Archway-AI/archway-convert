#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
# Keep local Cargo and workspace paths out of panic locations.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$(pwd)=/workspace"
cargo build --locked -p convert-kernel --target wasm32-unknown-unknown --release
mkdir -p packages/rules-engine/wasm
cp "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/convert_kernel.wasm" packages/rules-engine/wasm/
chmod 644 packages/rules-engine/wasm/convert_kernel.wasm
node crates/convert-kernel/wasm-manifest.mjs --write
