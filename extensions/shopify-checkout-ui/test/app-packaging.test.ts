/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../..");
const script = resolve(root, "scripts/check-shopify-app.mjs");
const app = "shopify.app.toml";
const discounts = "extensions/shopify-discounts/";
const manifest = discounts + "shopify.extension.toml";
const query = discounts + "src/cart_lines_discounts_generate_run.graphql";

it("checks the real Shopify package from the extension working directory", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("4 extensions");
});

it.each([
  [app, "customers/redact", "customers/removed", "customers/redact"],
  [app, 'client_id = ""', 'client_id = "fixture-only"', "client_id"],
  [
    app,
    "embedded = true",
    'embedded = true\nclient_secret = "fixture-only"',
    "forbidden credential",
  ],
  [manifest, "2026-10", "2026-07", "api_version"],
  [manifest, "input_query =", "removed =", "input_query"],
  [manifest, "--features discounts", "--features rules", "command"],
  [query, "", "", "file missing"],
  [query, "cart {", "cart {} {", "expected name"],
  [discounts + "src/index.ts", "export function cartLines", "function cartLines", "missing export"],
  [
    "extensions/shopify-checkout-ui/src/checkout.ts",
    'export { mountCheckout as default } from "./controller.ts";',
    '/*\nexport { mountCheckout as default } from "./controller.ts";\n*/',
    "expected default export",
  ],
  [
    "extensions/shopify-checkout-ui/src/controller.ts",
    "export const mountCheckout =",
    "/*\nexport const mountCheckout =\n*/",
    "missing export mountCheckout",
  ],
] as const)("rejects %s drift at %s", async (file, before, after, diagnostic) => {
  const { verify } = await import(pathToFileURL(script).href);
  const errors: string[] = verify((path: string) => {
    if (path === file && !before) throw new Error("file missing");
    const text = readFileSync(resolve(root, path), "utf8");
    return path === file ? text.replace(before, after) : text;
  });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(file);
  expect(errors[0]).toContain(diagnostic);
  expect(errors[0]).not.toContain("fixture-only");
});

function leb128(value: number): number[] {
  const out: number[] = [];
  let n = value;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return out;
}

function section(id: number, body: number[]): number[] {
  return [id, ...leb128(body.length), ...body];
}

function buildWasm(exportsList: readonly string[], padToBytes?: number): Uint8Array {
  const count = exportsList.length;
  const bytes: number[] = [
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(3, [...leb128(count), ...Array<number>(count).fill(0)]),
    ...section(7, [
      ...leb128(count),
      ...exportsList.flatMap((name, i) => {
        const encoded = [...Buffer.from(name, "utf8")];
        return [...leb128(encoded.length), ...encoded, 0x00, ...leb128(i)];
      }),
    ]),
    ...section(10, [...leb128(count), ...Array.from({ length: count }, () => [2, 0, 0x0b]).flat()]),
  ];
  if (padToBytes !== undefined && padToBytes > bytes.length) {
    // Append a custom section (id 0) with 1-byte name "p" so the module reaches the exact byte target in O(1).
    const needed = padToBytes - bytes.length;
    let payloadLen = Math.max(0, needed - 8);
    for (let attempt = 0; attempt < 16; attempt++, payloadLen++) {
      const bodyLen = 2 + payloadLen;
      const total = 1 + leb128(bodyLen).length + bodyLen;
      if (total === needed) {
        return Uint8Array.from(
          Buffer.concat([
            Uint8Array.from(bytes),
            Uint8Array.from([0, ...leb128(bodyLen), 1, 0x70]),
            new Uint8Array(payloadLen),
          ]),
        );
      }
      if (total > needed) {
        throw new Error("Unable to pad WASM to exact byte length");
      }
    }
  }
  return Uint8Array.from(bytes);
}

it("enforces the strict <256 KiB WASM budget and required Shopify Function exports", async () => {
  const { checkWasm } = (await import(pathToFileURL(script).href)) as {
    checkWasm: (errors?: string[], readBytes?: (path: string) => Uint8Array) => string[];
  };
  const discountsPath =
    "extensions/shopify-discounts/target/wasm32-unknown-unknown/release/convert_kernel.wasm";
  const cartTransformPath =
    "extensions/shopify-cart-transform/target/wasm32-unknown-unknown/release/convert_kernel.wasm";
  const goodDiscounts = buildWasm(
    ["cartLinesDiscountsGenerateRun", "cartDeliveryOptionsDiscountsGenerateRun"],
    256 * 1024 - 1,
  );
  const goodCartTransform = buildWasm(["runCartTransform"]);

  expect(
    checkWasm([], (p) => {
      if (p === discountsPath) return goodDiscounts;
      if (p === cartTransformPath) return goodCartTransform;
      throw new Error("unexpected path " + p);
    }),
  ).toEqual([]);

  const atLimit = buildWasm(
    ["cartLinesDiscountsGenerateRun", "cartDeliveryOptionsDiscountsGenerateRun"],
    256 * 1024,
  );
  const sizeErrors = checkWasm([], (p) => (p === discountsPath ? atLimit : goodCartTransform));
  expect(sizeErrors).toHaveLength(1);
  expect(sizeErrors[0]).toContain("exceeds strict <256 KiB budget");

  const missingExportErrors = checkWasm([], (p) =>
    p === discountsPath ? buildWasm(["eval_discounts_json"]) : buildWasm([]),
  );
  expect(missingExportErrors).toHaveLength(3);
  expect(missingExportErrors.join("\n")).toContain("cartLinesDiscountsGenerateRun");
  expect(missingExportErrors.join("\n")).toContain("cartDeliveryOptionsDiscountsGenerateRun");
  expect(missingExportErrors.join("\n")).toContain("runCartTransform");

  const invalidBytes = checkWasm([], () => Uint8Array.from([0, 1, 2, 3]));
  expect(invalidBytes).toHaveLength(2);

  const missingFiles = checkWasm([], () => {
    throw new Error("ENOENT: missing artifact");
  });
  expect(missingFiles).toHaveLength(2);
  expect(missingFiles[0]).toContain("ENOENT");
});

it("smoke-runs each isolated binary and reports modules it cannot execute", async () => {
  const { smokeWasm } = (await import(pathToFileURL(script).href)) as {
    smokeWasm: (errors?: string[], readBytes?: (path: string) => Uint8Array) => string[];
  };
  // Exports alone are not enough: a module without its allocator cannot be driven.
  const noAllocator = smokeWasm([], () =>
    buildWasm(["cartLinesDiscountsGenerateRun", "runCartTransform"]),
  );
  expect(noAllocator).toHaveLength(2);
  expect(noAllocator.join("\n")).toContain("missing WASM export alloc");
  expect(smokeWasm([], () => Uint8Array.from([0, 1, 2, 3]))).toHaveLength(2);
  const missing = smokeWasm([], () => {
    throw new Error("ENOENT: missing artifact");
  });
  expect(missing).toHaveLength(2);
  expect(missing[0]).toContain("ENOENT");
});
