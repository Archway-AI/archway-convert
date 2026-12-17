// Deterministic source-to-WASM freshness manifest for crates/convert-kernel.
// Verifies that packages/rules-engine/wasm/convert_kernel.wasm was built from the exact
// current Rust sources, Cargo.lock, rust-toolchain.toml, and build-wasm.sh across macOS and Linux.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WASM_PATH = join(ROOT, "packages/rules-engine/wasm/convert_kernel.wasm");
const META_PATH = join(ROOT, "packages/rules-engine/wasm/convert_kernel.meta.json");

const FIXED_INPUTS = [
  "rust-toolchain.toml",
  "Cargo.toml",
  "Cargo.lock",
  "crates/convert-kernel/Cargo.toml",
  "crates/convert-kernel/build-wasm.sh",
];

function collectFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
    } else if (name.endsWith(".rs")) {
      out.push(relative(ROOT, full).split("\\").join("/"));
    }
  }
  return out;
}

function computeSourceSha256() {
  const inputs = [
    ...FIXED_INPUTS,
    ...collectFiles(join(ROOT, "crates/convert-kernel/src")),
  ].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const rel of inputs) {
    const bytes = readFileSync(join(ROOT, rel));
    hash.update(rel);
    hash.update("\0");
    hash.update(String(bytes.byteLength));
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function parseToolchain() {
  const raw = readFileSync(join(ROOT, "rust-toolchain.toml"), "utf8");
  const match = /channel\s*=\s*"([^"]+)"/.exec(raw);
  if (!match?.[1]) {
    throw new Error("Could not parse channel from rust-toolchain.toml");
  }
  return match[1];
}

function computeCurrentMeta() {
  if (!existsSync(WASM_PATH)) {
    throw new Error(
      `Missing WASM binary at ${WASM_PATH}. Run crates/convert-kernel/build-wasm.sh.`,
    );
  }
  const wasmBytes = readFileSync(WASM_PATH);
  return {
    schemaVersion: 1,
    toolchain: parseToolchain(),
    sourceSha256: computeSourceSha256(),
    wasmSha256: createHash("sha256").update(wasmBytes).digest("hex"),
    wasmBytes: wasmBytes.byteLength,
  };
}

const mode = process.argv[2];
if (mode === "--write") {
  const meta = computeCurrentMeta();
  writeFileSync(META_PATH, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  console.log(
    `wasm manifest written (${meta.wasmBytes} bytes, source ${meta.sourceSha256.slice(0, 12)})`,
  );
} else if (mode === "--check") {
  if (!existsSync(META_PATH)) {
    console.error(`Missing ${META_PATH}. Run crates/convert-kernel/build-wasm.sh.`);
    process.exit(1);
  }
  const expected = JSON.parse(readFileSync(META_PATH, "utf8"));
  const actual = computeCurrentMeta();
  const mismatches = [];
  for (const key of ["schemaVersion", "toolchain", "sourceSha256", "wasmSha256", "wasmBytes"]) {
    if (expected[key] !== actual[key]) {
      mismatches.push(`${key}: manifest=${String(expected[key])} actual=${String(actual[key])}`);
    }
  }
  if (mismatches.length > 0) {
    console.error("WASM manifest mismatch — rebuild with crates/convert-kernel/build-wasm.sh:");
    for (const line of mismatches) console.error(`  - ${line}`);
    process.exit(1);
  }
  console.log("wasm manifest ok");
} else {
  console.error("Usage: node crates/convert-kernel/wasm-manifest.mjs [--write|--check]");
  process.exit(2);
}
