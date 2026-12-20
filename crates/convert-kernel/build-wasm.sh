#!/bin/sh
# Builds packages/rules-engine/wasm/convert_kernel.wasm from crates/convert-kernel.
#   build-wasm.sh            rebuild using the canonical x86_64-unknown-linux-gnu toolchain (natively on
#                            x86_64 Linux, or via pinned Docker rust:1.100.1-slim on other hosts), then
#                            rewrite the committed WASM and its freshness manifest
#   build-wasm.sh --check    rebuild from scratch into a throwaway target dir (or $CARGO_TARGET_DIR when
#                            set), then fail unless the committed WASM is byte-for-byte that build and the
#                            manifest matches; nothing committed is touched
#   build-wasm.sh --native   build with the local host toolchain (for local dev when Docker is unavailable;
#                            CI enforces byte-for-byte parity with x86_64-unknown-linux-gnu)
set -eu
cd "$(dirname "$0")/../.."

CANONICAL_RUST_IMAGE="rust:1.100.1-slim@sha256:bdf548b9314415469f081d13981d641e7720fb716ca288af2006993cdf8fd819"
check=false
native=false
for arg in "$@"; do
  case "$arg" in
    --check) check=true ;;
    --native) native=true ;;
    *)
      echo "usage: crates/convert-kernel/build-wasm.sh [--check] [--native]" >&2
      exit 2
      ;;
  esac
done

host_os=$(uname -s)
host_arch=$(uname -m)
if [ "$native" = false ] && { [ "$host_os" != "Linux" ] || [ "$host_arch" != "x86_64" ]; }; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "error: canonical WASM builds target x86_64-unknown-linux-gnu and require Docker on $host_os/$host_arch" >&2
    echo "  install/start Docker, or pass --native for a local-only build (CI checks x86_64-unknown-linux-gnu)" >&2
    exit 1
  fi
  if [ "$check" = true ]; then
    tmp_out=$(mktemp -d)
    trap 'rm -rf "$tmp_out"' EXIT
    docker run --rm --platform linux/amd64 \
      -v "$(pwd):/workspace:ro" \
      -v "$tmp_out:/out" \
      -w /workspace \
      "$CANONICAL_RUST_IMAGE" \
      sh -eu -c '
        rustup target add wasm32-unknown-unknown >/dev/null
        export CARGO_TARGET_DIR=/tmp/convert-wasm-target
        export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-/usr/local/cargo}=/cargo --remap-path-prefix=/workspace=/workspace"
        cargo build --locked -p convert-kernel --target wasm32-unknown-unknown --release
        cp "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/convert_kernel.wasm" /out/convert_kernel.wasm
      '
    built="$tmp_out/convert_kernel.wasm"
  else
    docker run --rm --platform linux/amd64 \
      -v "$(pwd):/workspace" \
      -w /workspace \
      "$CANONICAL_RUST_IMAGE" \
      sh -eu -c '
        rustup target add wasm32-unknown-unknown >/dev/null
        export CARGO_TARGET_DIR=/tmp/convert-wasm-target
        export RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-/usr/local/cargo}=/cargo --remap-path-prefix=/workspace=/workspace"
        cargo build --locked -p convert-kernel --target wasm32-unknown-unknown --release
        mkdir -p packages/rules-engine/wasm
        cp "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/convert_kernel.wasm" packages/rules-engine/wasm/convert_kernel.wasm
        chmod 644 packages/rules-engine/wasm/convert_kernel.wasm
      '
    node crates/convert-kernel/wasm-manifest.mjs --write
    exit 0
  fi
else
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
fi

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
