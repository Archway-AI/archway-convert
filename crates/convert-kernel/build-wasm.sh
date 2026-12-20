#!/bin/sh
# Builds packages/rules-engine/wasm/convert_kernel.wasm from crates/convert-kernel.
#   build-wasm.sh          rebuild, then rewrite the committed WASM and its freshness manifest
#   build-wasm.sh --check  rebuild from scratch into a throwaway target dir (or $CARGO_TARGET_DIR when the caller
#                          sets it), then fail unless the committed WASM is byte-for-byte that build and the
#                          manifest matches; nothing committed is touched
set -eu
cd "$(dirname "$0")/../.."
case "${1:-}" in
  "") check=false ;;
  --check) check=true ;;
  *)
    echo "usage: crates/convert-kernel/build-wasm.sh [--check]" >&2
    exit 2
    ;;
esac
# A check never trusts a cached artifact: without an explicit target dir it builds into a fresh one.
if [ "$check" = true ] && [ -z "${CARGO_TARGET_DIR:-}" ]; then
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  export CARGO_TARGET_DIR="$tmp"
fi
# Keep local Cargo and workspace paths out of panic locations.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$(pwd)=/workspace"
cargo build --locked -p convert-kernel --target wasm32-unknown-unknown --release
built="${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/convert_kernel.wasm"
committed=packages/rules-engine/wasm/convert_kernel.wasm

if [ "$check" = false ]; then
  mkdir -p packages/rules-engine/wasm
  cp "$built" "$committed"
  chmod 644 "$committed"
  node crates/convert-kernel/wasm-manifest.mjs --write
  exit 0
fi

sha256() {
  node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$1"
}
node crates/convert-kernel/wasm-manifest.mjs --check
if ! cmp -s "$built" "$committed"; then
  echo "error: $committed is not the WASM a clean build of crates/convert-kernel produces" >&2
  echo "  committed sha256 $(sha256 "$committed")" >&2
  echo "  built     sha256 $(sha256 "$built")" >&2
  echo "  rebuild with crates/convert-kernel/build-wasm.sh and commit both WASM and manifest" >&2
  exit 1
fi
echo "convert_kernel.wasm matches a clean build (sha256 $(sha256 "$built"))"
