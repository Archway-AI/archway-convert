/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  [
    discounts + "src/reference.ts",
    "export function cartLines",
    "function cartLines",
    "missing export",
  ],
  [
    "extensions/shopify-checkout-ui/package.json",
    '"@shopify/ui-extensions": "2026.10.3"',
    '"@shopify/ui-extensions-removed": "2026.10.3"',
    "dependencies must pin @shopify/ui-extensions 2026.10.x",
  ],
  [
    "extensions/shopify-checkout-ui/package.json",
    '"@shopify/ui-extensions": "2026.10.3"',
    '"@shopify/ui-extensions": "^2026.10.3"',
    "dependencies must pin @shopify/ui-extensions 2026.10.x",
  ],
  [
    "extensions/shopify-checkout-ui/src/checkout.ts",
    'export { runCheckoutExtension as default } from "./shopify-runtime.ts";',
    '/*\nexport { runCheckoutExtension as default } from "./shopify-runtime.ts";\n*/',
    "expected default export runCheckoutExtension",
  ],
  [
    "extensions/shopify-checkout-ui/src/thank-you.ts",
    'export { runThankYouExtension as default } from "./shopify-runtime.ts";',
    'export { mountThankYou as default } from "./controller.ts";',
    "expected default export runThankYouExtension",
  ],
  [
    "extensions/shopify-checkout-ui/src/order-status.ts",
    "runOrderStatusExtension as default",
    "runCheckoutExtension as default",
    "expected default export runOrderStatusExtension",
  ],
  [
    "extensions/shopify-checkout-ui/src/shopify-runtime.ts",
    "export const runThankYouExtension =",
    "const runThankYouExtension =",
    "missing export runThankYouExtension",
  ],
  [
    "extensions/shopify-checkout-ui/src/controller.ts",
    "export const mountCheckout =",
    "/*\nexport const mountCheckout =\n*/",
    "missing export mountCheckout",
  ],
  [
    "extensions/shopify-checkout-ui/shopify.extension.toml",
    '[[extensions.settings.fields]]\nkey = "tenant_id"',
    '[[extensions.settings.fields]]\nkey = "api_base_url"\ntype = "single_line_text_field"\nname = "API base URL"\n\n[[extensions.settings.fields]]\nkey = "tenant_id"',
    "extensions.settings.fields expected 2 table(s)",
  ],
  [
    "extensions/shopify-checkout-ui/shopify.extension.toml",
    'key = "tenant_id"',
    'key = "api_base_url"',
    "extensions.settings.fields[0].key expected",
  ],
  [
    "extensions/shopify-post-purchase/shopify.extension.toml",
    'module = "./src/index.ts"\nexport = "renderHandler"',
    'module = "./src/entry.ts"\nexport = "renderHandler"',
    "module",
  ],
  [
    "extensions/shopify-post-purchase/shopify.extension.toml",
    'export = "shouldRenderHandler"',
    'export = "handleShouldRender"',
    "export",
  ],
  [
    "extensions/shopify-post-purchase/src/index.ts",
    "export async function renderHandler(",
    "async function renderHandler(",
    "missing export renderHandler",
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

it.each(["shopify-discounts", "shopify-cart-transform"])(
  "rejects a JS entry in the %s Rust function",
  async (dir) => {
    const entry = "extensions/" + dir + "/src/index.ts";
    const { verify } = await import(pathToFileURL(script).href);
    const errors: string[] = verify((path: string) =>
      path === entry
        ? 'export * from "./reference.ts";\n'
        : readFileSync(resolve(root, path), "utf8"),
    );
    expect(errors).toEqual([
      entry + ": forbidden JS entry src/index.* breaks Shopify CLI Rust function detection",
    ]);
  },
);

it("checks readiness from the CLI and as a function", async () => {
  const result = spawnSync(process.execPath, [script, "--check-readiness"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("6-scope parity passed");
  const { checkReadiness } = await import(pathToFileURL(script).href);
  expect(checkReadiness()).toEqual([]);
});

it.each([
  [
    "extensions/shopify-post-purchase/src/shopify-runtime.ts",
    "export function registerPostPurchaseExtension(",
    "function registerPostPurchaseExtension(",
    "missing export registerPostPurchaseExtension",
  ],
  [
    "extensions/shopify-post-purchase/src/index.ts",
    "export function bootPostPurchaseWorker(",
    "function bootPostPurchaseWorker(",
    "missing export bootPostPurchaseWorker",
  ],
  [
    "extensions/shopify-post-purchase/src/index.ts",
    "\nbootPostPurchaseWorker();\n",
    "\n",
    "missing top-level bootPostPurchaseWorker()",
  ],
  [
    "extensions/shopify-post-purchase/src/index.ts",
    "registerPostPurchaseExtension(extend",
    "void (extend",
    "must call registerPostPurchaseExtension",
  ],
  [
    "extensions/shopify-post-purchase/src/index.ts",
    '} from "./shopify-runtime.ts";\n',
    '} from "./shopify-runtime.ts";\nimport pg from "pg";\n',
    "may only import local modules: pg",
  ],
  [
    "extensions/shopify-post-purchase/src/index.ts",
    'export * from "./controller.ts";\n',
    'export * from "./controller.ts";\nexport * from "pg";\n',
    "may only import local modules: pg",
  ],
  [
    "extensions/shopify-checkout-ui/src/shopify-runtime.ts",
    "export function createShopifySessionClient(",
    "function createShopifySessionClient(",
    "missing export createShopifySessionClient",
  ],
  [
    "packages/host/src/shopify-functions-admin.ts",
    "export function createShopifyFunctionsReconciler(",
    "function createShopifyFunctionsReconciler(",
    "missing export createShopifyFunctionsReconciler",
  ],
  [
    "apps/api/src/shopify-session-auth.ts",
    "export function verifyShopifyCheckoutSessionToken(",
    "/*\nexport function verifyShopifyCheckoutSessionToken(*/ function x(",
    "missing export verifyShopifyCheckoutSessionToken",
  ],
  [
    "apps/api/src/runtime/shopify.ts",
    "export function createShopifyRuntimeAdapters(",
    "function createShopifyRuntimeAdapters(",
    "missing export createShopifyRuntimeAdapters",
  ],
  [
    "apps/api/src/runtime/env.ts",
    '  "write_cart_transforms",\n',
    "",
    "SHOPIFY_REQUIRED_SCOPES expected",
  ],
  [
    "apps/api/src/runtime/env.ts",
    '"read_orders",\n  "write_orders"',
    '"write_orders",\n  "read_orders"',
    "SHOPIFY_REQUIRED_SCOPES expected",
  ],
  [
    "shopify.app.toml",
    "automatically_update_urls_on_dev = false\n",
    "automatically_update_urls_on_dev = false\ninclude_config_on_deploy = true\n",
    "build[0].unexpected field",
  ],
  [
    "docs/shopify-plus-deploy.md",
    "| `write_cart_transforms` |",
    "| `write_products`        |",
    "scope table expected",
  ],
  [
    "docs/shopify-plus-deploy.md",
    "write_discounts,write_cart_transforms`",
    "write_discounts`",
    "scope list expected",
  ],
] as const)("readiness rejects %s drift at %s", async (file, before, after, diagnostic) => {
  const { checkReadiness } = await import(pathToFileURL(script).href);
  const errors: string[] = checkReadiness((path: string) => {
    const text = readFileSync(resolve(root, path), "utf8");
    if (path === file) {
      expect(text).toContain(before);
      return text.replace(before, after);
    }
    return text;
  });
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(file);
  expect(errors[0]).toContain(diagnostic);
});

const devOrigin = "https://convert-dev.archway.test";
function devConfig(): string {
  return readFileSync(resolve(root, app), "utf8")
    .replace('client_id = ""', 'client_id = "0123456789abcdef0123456789abcdef"')
    .replaceAll("https://convert.example.com", devOrigin);
}

it("accepts a filled-in dev config from the CLI and as a function", async () => {
  const { checkDevConfig } = await import(pathToFileURL(script).href);
  expect(checkDevConfig(devConfig())).toEqual([]);
  const dir = mkdtempSync(join(tmpdir(), "convert-dev-config-"));
  try {
    const path = join(dir, "shopify.app.dev.toml");
    writeFileSync(path, devConfig());
    const ok = spawnSync(process.execPath, [script, "--dev-config", path], { encoding: "utf8" });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("Dev config");
    writeFileSync(path, readFileSync(resolve(root, app), "utf8"));
    const bad = spawnSync(process.execPath, [script, "--dev-config", path], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("client_id invalid");
    const missing = spawnSync(process.execPath, [script, "--dev-config"], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("missing path");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  [
    "an empty client_id",
    'client_id = "0123456789abcdef0123456789abcdef"',
    'client_id = ""',
    "client_id invalid",
  ],
  [
    "a REPLACE_ME client_id",
    'client_id = "0123456789abcdef0123456789abcdef"',
    'client_id = "REPLACE_ME"',
    "client_id invalid",
  ],
  [
    "a fixture client_id",
    'client_id = "0123456789abcdef0123456789abcdef"',
    'client_id = "fixture-only"',
    "client_id invalid",
  ],
  [
    "an example.com origin",
    `application_url = "${devOrigin}"`,
    'application_url = "https://convert.example.com"',
    "application_url invalid",
  ],
  [
    "a bare example.com origin",
    `application_url = "${devOrigin}"`,
    'application_url = "https://example.com"',
    "application_url invalid",
  ],
  [
    "an http origin",
    `application_url = "${devOrigin}"`,
    'application_url = "http://convert-dev.archway.test"',
    "application_url invalid",
  ],
  [
    "an origin with a path",
    `application_url = "${devOrigin}"`,
    `application_url = "${devOrigin}/app"`,
    "application_url invalid",
  ],
  [
    "a foreign redirect",
    `${devOrigin}/v1/host/oauth/callback`,
    "https://other.archway.test/v1/host/oauth/callback",
    "redirect_urls expected",
  ],
  [
    "two redirects",
    `["${devOrigin}/v1/host/oauth/callback"]`,
    `["${devOrigin}/v1/host/oauth/callback", "${devOrigin}/x"]`,
    "redirect_urls invalid",
  ],
  ["a changed scope", "write_cart_transforms", "write_products", "scopes expected"],
  ["a changed webhook", "orders/create", "orders/updated", "topics expected"],
  [
    "a changed build table",
    "automatically_update_urls_on_dev = false",
    "automatically_update_urls_on_dev = true",
    "automatically_update_urls_on_dev expected",
  ],
  [
    "the deprecated include_config_on_deploy",
    "automatically_update_urls_on_dev = false",
    "automatically_update_urls_on_dev = false\ninclude_config_on_deploy = true",
    "build[0].unexpected field",
  ],
  ["an embedded POS", "[pos]\nembedded = false", "[pos]\nembedded = true", "embedded expected"],
  [
    "a credential field",
    "embedded = true",
    'embedded = true\nclient_secret = "s3cr3t-canary"',
    "forbidden credential",
  ],
  [
    "an access token field",
    "embedded = true",
    'embedded = true\naccess_token = "canary"',
    "forbidden credential",
  ],
] as const)("rejects a dev config with %s", async (_label, before, after, diagnostic) => {
  const { checkDevConfig } = await import(pathToFileURL(script).href);
  const source = devConfig();
  expect(source).toContain(before);
  const errors: string[] = checkDevConfig(source.replace(before, after));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(diagnostic);
  expect(errors[0]).not.toContain("canary");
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

const WASI_IMPORT = "wasi_snapshot_preview1.fd_read";

function encodeName(name: string): number[] {
  const encoded = [...Buffer.from(name, "utf8")];
  return [...leb128(encoded.length), ...encoded];
}

function buildWasm(
  exportsList: readonly string[],
  padToBytes?: number,
  imports: readonly string[] = [WASI_IMPORT],
  withMemory = true,
  signature: { params?: number; result?: boolean } = {},
): Uint8Array {
  const params = signature.params ?? 0;
  const returnsValue = signature.result ?? false;
  const count = exportsList.length;
  const offset = imports.length;
  const bytes: number[] = [
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(1, [
      1,
      0x60,
      params,
      ...Array<number>(params).fill(0x7f),
      returnsValue ? 1 : 0,
      ...(returnsValue ? [0x7f] : []),
    ]),
    ...(offset
      ? section(2, [
          ...leb128(offset),
          ...imports.flatMap((entry) => {
            const dot = entry.indexOf(".");
            return [
              ...encodeName(entry.slice(0, dot)),
              ...encodeName(entry.slice(dot + 1)),
              0x00,
              0,
            ];
          }),
        ])
      : []),
    ...section(3, [...leb128(count), ...Array<number>(count).fill(0)]),
    ...(withMemory ? section(5, [1, 0x00, 1]) : []),
    ...section(7, [
      ...leb128(count + (withMemory ? 1 : 0)),
      ...exportsList.flatMap((name, i) => [...encodeName(name), 0x00, ...leb128(offset + i)]),
      ...(withMemory ? [...encodeName("memory"), 0x02, 0] : []),
    ]),
    ...section(10, [
      ...leb128(count),
      ...Array.from({ length: count }, () =>
        returnsValue ? [4, 0, 0x41, 0, 0x0b] : [2, 0, 0x0b],
      ).flat(),
    ]),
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
    "extensions/shopify-discounts/target/wasm32-wasip1/release/convert_kernel.wasm";
  const cartTransformPath =
    "extensions/shopify-cart-transform/target/wasm32-wasip1/release/convert_kernel.wasm";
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

it("requires WASI-only imports, matching Shopify function-runner module validation", async () => {
  const { checkWasm } = (await import(pathToFileURL(script).href)) as {
    checkWasm: (errors?: string[], readBytes?: (path: string) => Uint8Array) => string[];
  };
  const names = ["cartLinesDiscountsGenerateRun", "cartDeliveryOptionsDiscountsGenerateRun"];
  const other = (p: string) => (p.includes("discounts") ? names : ["runCartTransform"]);
  const check = (imports: string[], withMemory = true) =>
    checkWasm([], (p) => buildWasm(other(p), undefined, imports, withMemory)).join("\n");

  expect(check(["wasi_snapshot_preview1.fd_read", "wasi_snapshot_preview1.fd_write"])).toBe("");
  expect(check([])).toContain("no wasi_snapshot_preview1 imports");
  expect(check(["env.abort"])).toContain("non-WASI imports: env.abort");
  expect(
    check(["wasi_snapshot_preview1.fd_read", "shopify_function_v2.shopify_function_input_get"]),
  ).toContain("shopify_function_v2");
  expect(check([WASI_IMPORT], false)).toContain("missing WASM export memory");
});

it("smoke-runs each isolated binary and reports modules it cannot execute", async () => {
  const { smokeWasm } = (await import(pathToFileURL(script).href)) as {
    smokeWasm: (errors?: string[], readBytes?: (path: string) => Uint8Array) => string[];
  };
  const targets = (p: string) =>
    p.includes("discounts")
      ? ["cartLinesDiscountsGenerateRun", "cartDeliveryOptionsDiscountsGenerateRun"]
      : ["runCartTransform"];
  // A pointer/length module without WASI imports is not what function-runner can drive.
  const noWasi = smokeWasm([], (p) => buildWasm(targets(p), undefined, []));
  expect(noWasi).toHaveLength(2);
  expect(noWasi.join("\n")).toContain("no wasi_snapshot_preview1 imports");
  const foreign = smokeWasm([], (p) => buildWasm(targets(p), undefined, ["env.alloc"]));
  expect(foreign).toHaveLength(2);
  expect(foreign.join("\n")).toContain("non-WASI imports: env.alloc");
  const conflicting = smokeWasm([], (p) =>
    buildWasm(targets(p), undefined, [
      WASI_IMPORT,
      "shopify_function_v2.shopify_function_input_get",
    ]),
  );
  expect(conflicting).toHaveLength(2);
  expect(conflicting.join("\n")).toContain("shopify_function_v2");
  const noExport = smokeWasm([], () => buildWasm(["cartLinesDiscountsGenerateRun"]));
  expect(noExport).toHaveLength(2);
  expect(noExport.join("\n")).toContain("missing WASM export");
  expect(smokeWasm([], () => Uint8Array.from([0, 1, 2, 3]))).toHaveLength(2);
  const missing = smokeWasm([], () => {
    throw new Error("ENOENT: missing artifact");
  });
  expect(missing).toHaveLength(2);
  expect(missing[0]).toContain("ENOENT");
});

it("rejects exports that are not exactly () -> ()", async () => {
  const { checkWasm, smokeWasm } = (await import(pathToFileURL(script).href)) as {
    checkWasm: (errors?: string[], readBytes?: (path: string) => Uint8Array) => string[];
    smokeWasm: (errors?: string[], readBytes?: (path: string) => Uint8Array) => string[];
  };
  const targets = (p: string) =>
    p.includes("discounts")
      ? ["cartLinesDiscountsGenerateRun", "cartDeliveryOptionsDiscountsGenerateRun"]
      : ["runCartTransform"];
  const build = (p: string, signature: { params?: number; result?: boolean }) =>
    buildWasm(targets(p), undefined, [WASI_IMPORT], true, signature);

  expect(checkWasm([], (p) => build(p, {}))).toEqual([]);
  const withParam = checkWasm([], (p) => build(p, { params: 1 }));
  expect(withParam).toHaveLength(3);
  expect(withParam.join("\n")).toContain("takes parameters");
  const paramSmoke = smokeWasm([], (p) => build(p, { params: 1 }));
  expect(paramSmoke.join("\n")).toContain("takes parameters");
  const withResult = smokeWasm([], (p) => build(p, { result: true }));
  expect(withResult).toHaveLength(2);
  expect(withResult.join("\n")).toContain("returns a value");
});
