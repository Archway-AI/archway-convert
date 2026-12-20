import { createHash } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WASI } from "node:wasi";
import { FORBIDDEN_CLIENT_BRAND_RE } from "./client-brand.mjs";

const root = resolve(import.meta.dirname, "..");
const version = "2026-10";
const origin = "https://convert.example.com";
const uri = "/v1/webhooks/shopify";
const artifact = "target/wasm32-wasip1/release/convert_kernel.wasm";
const WASI_MODULE = "wasi_snapshot_preview1";
const MAX_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const app = {
  "": [
    {
      client_id: "",
      name: "Archway Convert",
      handle: "archway-convert",
      application_url: origin,
      embedded: true,
    },
  ],
  build: [{ automatically_update_urls_on_dev: false }],
  access_scopes: [
    {
      scopes:
        "read_products,read_orders,write_orders,read_discounts,write_discounts,write_cart_transforms",
    },
  ],
  auth: [{ redirect_urls: [origin + "/v1/host/oauth/callback"] }],
  webhooks: [{ api_version: version }],
  "webhooks.subscriptions": [
    { compliance_topics: ["customers/data_request", "customers/redact", "shop/redact"], uri },
    { topics: ["app/uninstalled", "orders/create"], uri },
  ],
  pos: [{ embedded: false }],
};

function extension(name, handle, type, targets) {
  return {
    "": [{ api_version: version }],
    extensions: [{ name, handle, type }],
    "extensions.targeting": targets,
  };
}

function functionExtension(feature, name, key, targets) {
  return {
    ...extension(
      name,
      "convert-" + feature,
      "function",
      targets.map(([target, symbol]) => ({
        target,
        input_query: "src/" + target.replaceAll(/[.-]/g, "_") + ".graphql",
        input_variables: { namespace: "$app:convert", key },
        export: symbol,
      })),
    ),
    "extensions.build": [
      {
        command:
          "cargo build --locked -p convert-kernel --release --target wasm32-wasip1 --target-dir target --no-default-features --features " +
          feature,
        path: artifact,
      },
    ],
  };
}

const contracts = {
  "checkout-ui": {
    ...extension("Convert checkout blocks", "convert-checkout-blocks", "ui_extension", [
      { target: "purchase.checkout.block.render", module: "./src/checkout.ts" },
      { target: "purchase.thank-you.block.render", module: "./src/thank-you.ts" },
      { target: "customer-account.order-status.block.render", module: "./src/order-status.ts" },
    ]),
    "extensions.capabilities": [{ network_access: true }],
    "extensions.settings": [{}],
    "extensions.settings.fields": [
      ["api_base_url", "API base URL"],
      ["tenant_id", "Tenant ID"],
      ["slot", "Block slot"],
    ].map(([key, name]) => ({ key, name, type: "single_line_text_field" })),
  },
  discounts: functionExtension("discounts", "Convert discounts", "function-configuration", [
    ["cart.lines.discounts.generate.run", "cartLinesDiscountsGenerateRun"],
    ["cart.delivery-options.discounts.generate.run", "cartDeliveryOptionsDiscountsGenerateRun"],
  ]),
  "cart-transform": functionExtension(
    "cart-transform",
    "Convert cart transform",
    "cart-transform-configuration",
    [["cart.transform.run", "runCartTransform"]],
  ),
  "post-purchase": extension(
    "Post-purchase offers",
    "convert-post-purchase",
    "checkout_post_purchase",
    [
      {
        target: "Checkout::PostPurchase::ShouldRender",
        module: "./src/index.ts",
        export: "shouldRenderHandler",
      },
      {
        target: "Checkout::PostPurchase::Render",
        module: "./src/index.ts",
        export: "renderHandler",
      },
    ],
  ),
};

/** TypeScript reference adapter for a Rust function; never `src/index.*` (see `verify()`). */
const FUNCTION_REFERENCE = "src/reference.ts";
const FORBIDDEN_FUNCTION_ENTRIES = [
  "src/index.ts",
  "src/index.tsx",
  "src/index.js",
  "src/index.jsx",
];
/** Shopify CLI resolves `@shopify/ui-extensions/<target>` while building the checkout UI extension. */
const CHECKOUT_UI_PACKAGE = "extensions/shopify-checkout-ui/package.json";
const UI_EXTENSIONS_PACKAGE = "@shopify/ui-extensions";
const UI_EXTENSIONS_VERSION_RE = new RegExp("^" + version.replace("-", "\\.") + "\\.\\d+$");

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "");

/** A top-level `export const NAME =` or `export (async) function NAME(`. */
function exportsSymbol(source, symbol) {
  return new RegExp(
    "^export (?:const " + symbol + " =|(?:async )?function " + symbol + "[<(])",
    "m",
  ).test(stripComments(source));
}

/** Each checkout UI module's default export and the controller mount it builds on. */
const CHECKOUT_ENTRIES = {
  "./src/checkout.ts": ["runCheckoutExtension", "mountCheckout"],
  "./src/thank-you.ts": ["runThankYouExtension", "mountThankYou"],
  "./src/order-status.ts": ["runOrderStatusExtension", "mountOrderStatus"],
};

function manifest(source, contract) {
  requireThat(!FORBIDDEN_CLIENT_BRAND_RE.test(source), "forbidden client brand");
  const tables = Object.create(null);
  let row = {};
  tables[""] = [row];
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    const where = "line " + (index + 1);
    if (line.startsWith("#")) {
      requireThat(
        line === "# Isolated kernel build only. See docs/shopify-plus-deploy.md before deployment.",
        where + " unexpected comment",
      );
      continue;
    }
    const header = /^(\[{1,2})([\w.]+)(\]{1,2})$/.exec(line);
    if (header) {
      const [, open, key, close] = header;
      const array = [
        "webhooks.subscriptions",
        "extensions",
        "extensions.targeting",
        "extensions.settings.fields",
      ].includes(key);
      requireThat(
        Object.hasOwn(contract, key) &&
          open.length === close.length &&
          open.length === (array ? 2 : 1),
        where + " unexpected table",
      );
      if (key.startsWith("extensions."))
        requireThat(tables.extensions, where + " missing extensions");
      row = {};
      (tables[key] ??= []).push(row);
      continue;
    }
    const field = /^([a-z_]+)\s*=\s*(.+)$/.exec(line);
    requireThat(field, where + " invalid assignment");
    const [, key, value] = field;
    requireThat(
      !/secret|password|token|private_key/.test(key),
      where + " forbidden credential field",
    );
    requireThat(!Object.hasOwn(row, key), where + " duplicate " + key);

    const variables = /^\{\s*namespace\s*=\s*"([^"]+)",\s*key\s*=\s*"([^"]+)"\s*\}$/.exec(value);
    requireThat(!value.startsWith("{") || variables, where + " invalid inline table");
    try {
      row[key] = variables ? { namespace: variables[1], key: variables[2] } : JSON.parse(value);
    } catch {
      throw new Error(where + " invalid " + key);
    }
  }
  for (const [table, rows] of Object.entries(contract)) {
    requireThat(
      tables[table]?.length === rows.length,
      table + " expected " + rows.length + " table(s)",
    );
    for (const [i, expected] of rows.entries()) {
      const actual = tables[table][i];
      const label = table ? table + "[" + i + "]." : "";
      for (const [key, value] of Object.entries(expected)) {
        // A function is a predicate (dev configs); it never echoes the value it rejects.
        if (typeof value === "function") requireThat(value(actual[key]), label + key + " invalid");
        else
          requireThat(
            isDeepStrictEqual(actual[key], value),
            label + key + " expected " + JSON.stringify(value),
          );
      }
      requireThat(
        Object.keys(actual).length === Object.keys(expected).length,
        label + "unexpected field",
      );
    }
  }
  return tables;
}

function checkQuery(source) {
  const tokens =
    source
      .match(/#[^\r\n]*|"(?:[^"\\\r\n]|\\.)*"|\.\.\.|[_A-Za-z]\w*|[^\s,]/g)
      ?.filter((t) => !t.startsWith("#")) ?? [];
  let i = 0;
  function take(t) {
    if (tokens[i] !== t) return false;
    i++;
    return true;
  }
  function need(t) {
    requireThat(take(t), "expected " + t + " at token " + (i + 1));
  }
  function name() {
    requireThat(/^[_A-Za-z]\w*$/.test(tokens[i] ?? ""), "expected name at token " + (i + 1));
    i++;
  }
  function value(variable) {
    if (variable && take("$")) name();
    else if (take("[")) need("]");
    else {
      requireThat(tokens[i]?.startsWith('"'), "expected string or list");
      JSON.parse(tokens[i++]);
    }
  }
  function selection() {
    need("{");
    do {
      if (take("...")) {
        need("on");
        name();
        selection();
      } else {
        name();
        if (take(":")) name();
        if (take("(")) {
          do {
            name();
            need(":");
            value(true);
          } while (!take(")"));
        }
        if (tokens[i] === "{") selection();
      }
    } while (!take("}"));
  }
  need("query");
  name();
  if (take("(")) {
    do {
      need("$");
      name();
      need(":");
      const list = take("[");
      name();
      take("!");
      if (list) {
        need("]");
        take("!");
      }
      if (take("=")) value(false);
    } while (!take(")"));
  }
  selection();
  requireThat(i === tokens.length, "unexpected trailing tokens");
}

export function verify(read = (path) => readFileSync(resolve(root, path), "utf8")) {
  const errors = [];
  function check(path, validate) {
    try {
      return validate(read(path));
    } catch (error) {
      errors.push(path + ": " + error.message);
    }
  }
  check("shopify.app.toml", (source) => manifest(source, app));
  const dirs = readdirSync(resolve(root, "extensions"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("shopify-"))
    .map((entry) => entry.name);
  for (const dir of dirs) {
    if (!Object.hasOwn(contracts, dir.slice(8)))
      errors.push("extensions/" + dir + ": unregistered extension");
  }
  for (const [feature, contract] of Object.entries(contracts)) {
    const base = "extensions/shopify-" + feature + "/";
    const tables = check(base + "shopify.extension.toml", (source) => manifest(source, contract));
    if (!tables) continue;
    const rustFunction = Boolean(tables["extensions.build"]);
    for (const target of tables["extensions.targeting"]) {
      if (target.input_query) check(base + target.input_query, checkQuery);
      const module = target.module ?? (rustFunction ? FUNCTION_REFERENCE : "src/index.ts");
      check(base + module.replace(/^\.\//, ""), (source) => {
        if (target.export) {
          const symbol = target.export;
          requireThat(
            new RegExp("^export (?:async )?function " + symbol + "[<(]", "m").test(
              source.replace(/\/\*[\s\S]*?\*\//g, ""),
            ),
            "missing export " + symbol,
          );
        } else {
          const binding = /^export \{ (\w+) as default \} from "\.\/shopify-runtime\.ts";$/m.exec(
            stripComments(source),
          );
          const [runtime, controller] = CHECKOUT_ENTRIES[target.module];
          requireThat(binding?.[1] === runtime, "expected default export " + runtime);
          check(base + "src/shopify-runtime.ts", (text) =>
            requireThat(exportsSymbol(text, runtime), "missing export " + runtime),
          );
          check(base + "src/controller.ts", (text) =>
            requireThat(exportsSymbol(text, controller), "missing export " + controller),
          );
        }
      });
    }
    if (rustFunction) {
      // Shopify CLI classifies a function as JavaScript when `src/index.{ts,js}` exists and then
      // ignores `[extensions.build]`, so the TypeScript reference adapter must live elsewhere.
      for (const entry of FORBIDDEN_FUNCTION_ENTRIES) {
        let present = true;
        try {
          read(base + entry);
        } catch {
          present = false;
        }
        if (present)
          errors.push(
            base +
              entry +
              ": forbidden JS entry src/index.* breaks Shopify CLI Rust function detection",
          );
      }
      check("crates/convert-kernel/Cargo.toml", (cargo) => {
        requireThat(
          /^name = "convert-kernel"$/m.test(cargo) &&
            cargo.includes('"cdylib"') &&
            new RegExp("^" + feature + " = \\[\\]$", "m").test(cargo),
          "missing build target for " + feature,
        );
      });
      check("Cargo.toml", (cargo) =>
        requireThat(cargo.includes('"crates/convert-kernel"'), "missing kernel workspace member"),
      );
    }
  }
  check(CHECKOUT_UI_PACKAGE, (source) => {
    const pinned = JSON.parse(source).dependencies?.[UI_EXTENSIONS_PACKAGE];
    requireThat(
      typeof pinned === "string" && UI_EXTENSIONS_VERSION_RE.test(pinned),
      "dependencies must pin " + UI_EXTENSIONS_PACKAGE + " " + version.replace("-", ".") + ".x",
    );
  });
  return errors;
}

const SCOPES = app.access_scopes[0].scopes.split(",");

/** Source modules whose runtime bindings must exist before a Plus development store run. */
const READINESS_EXPORTS = {
  "extensions/shopify-checkout-ui/src/shopify-runtime.ts": [
    "runCheckoutExtension",
    "runThankYouExtension",
    "runOrderStatusExtension",
    "createShopifySessionClient",
  ],
  "extensions/shopify-post-purchase/src/shopify-runtime.ts": [
    "registerPostPurchaseExtension",
    "createPostPurchaseHandlers",
    "createShopifyPostPurchaseClient",
    "mapShopifyPostPurchaseInput",
    "parseOutstandingCharge",
  ],
  "extensions/shopify-post-purchase/src/index.ts": [
    "shouldRenderHandler",
    "renderHandler",
    "bootPostPurchaseWorker",
    "resolvePostPurchaseRuntimeConfig",
  ],
  "packages/host/src/shopify-functions-admin.ts": [
    "createShopifyFunctionAdminPort",
    "createShopifyFunctionsReconciler",
  ],
  "apps/api/src/shopify-session-auth.ts": ["verifyShopifyCheckoutSessionToken"],
  "apps/api/src/runtime/shopify.ts": ["createShopifyRuntimeAdapters"],
};

const sameList = (actual, expected) =>
  actual.length === expected.length && actual.every((scope, i) => scope === expected[i]);

/** `verify()` plus the runtime bindings and one scope list across the app TOML, the runtime env and the docs. */
export function checkReadiness(read = (path) => readFileSync(resolve(root, path), "utf8")) {
  const errors = verify(read);
  function check(path, validate) {
    try {
      validate(read(path));
    } catch (error) {
      errors.push(path + ": " + error.message);
    }
  }
  for (const [path, symbols] of Object.entries(READINESS_EXPORTS)) {
    check(path, (source) => {
      for (const symbol of symbols)
        requireThat(exportsSymbol(source, symbol), "missing export " + symbol);
    });
  }
  // Shopify CLI discovers the post-purchase worker at `src/index.{js,jsx,ts,tsx}`. That module must register both
  // targets when Shopify loads it, and stay runtime-pure.
  check("extensions/shopify-post-purchase/src/index.ts", (source) => {
    const code = stripComments(source);
    requireThat(
      /^bootPostPurchaseWorker\(\);$/m.test(code),
      "missing top-level bootPostPurchaseWorker()",
    );
    requireThat(
      /registerPostPurchaseExtension\(/.test(code),
      "bootPostPurchaseWorker must call registerPostPurchaseExtension",
    );
    const imports = [...code.matchAll(/^(?:import|export)[^;]*?from "([^"]+)";$/gms)].map(
      (m) => m[1],
    );
    requireThat(imports.length > 0, "missing runtime import");
    for (const specifier of imports) {
      requireThat(
        specifier.startsWith("./"),
        "worker entry may only import local modules: " + specifier,
      );
    }
  });
  check("apps/api/src/runtime/env.ts", (source) => {
    const list = /^export const SHOPIFY_REQUIRED_SCOPES = \[([^\]]*)\] as const;$/m.exec(source);
    requireThat(list, "missing SHOPIFY_REQUIRED_SCOPES");
    const scopes = [...list[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
    requireThat(sameList(scopes, SCOPES), "SHOPIFY_REQUIRED_SCOPES expected " + SCOPES.join(","));
  });
  check("docs/shopify-plus-deploy.md", (source) => {
    const table = [...source.matchAll(/^\| `([a-z_]+)` +\|/gm)].map((m) => m[1]);
    requireThat(sameList(table, SCOPES), "scope table expected " + SCOPES.join(","));
    const lists = [...source.matchAll(/`((?:read|write)_[a-z_]+(?:,(?:read|write)_[a-z_]+)+)`/g)];
    requireThat(lists.length > 0, "missing comma-separated scope list");
    for (const [, list] of lists) {
      requireThat(sameList(list.split(","), SCOPES), "scope list expected " + SCOPES.join(","));
    }
  });
  return errors;
}

const DEV_PLACEHOLDER_IDS = new Set(["", "replace_me", "fixture-only"]);
const CALLBACK_PATH = "/v1/host/oauth/callback";

function isDevOrigin(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  const host = url.hostname;
  return (
    url.protocol === "https:" &&
    value === url.origin &&
    !url.port &&
    host !== "example.com" &&
    !host.endsWith(".example.com")
  );
}

const devApp = {
  ...app,
  "": [
    {
      ...app[""][0],
      client_id: (value) =>
        typeof value === "string" &&
        /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
        !DEV_PLACEHOLDER_IDS.has(value.toLowerCase()),
      application_url: isDevOrigin,
    },
  ],
  auth: [
    {
      redirect_urls: (value) =>
        Array.isArray(value) && value.length === 1 && typeof value[0] === "string",
    },
  ],
};

/**
 * Validates a merchant or development `shopify.app.dev.toml` against the checked-in contract. Only the client ID,
 * the HTTPS origin and its callback may differ; scopes, webhooks, build and POS must match and no credential field
 * or client brand may appear.
 */
export function checkDevConfig(source) {
  try {
    const tables = manifest(source, devApp);
    const devOrigin = tables[""][0].application_url;
    requireThat(
      isDeepStrictEqual(tables.auth[0].redirect_urls, [devOrigin + CALLBACK_PATH]),
      "auth[0].redirect_urls expected [application_url + " + JSON.stringify(CALLBACK_PATH) + "]",
    );
    return [];
  } catch (error) {
    return [error.message];
  }
}

/**
 * Mirrors `Shopify/function-runner` `validated_module.rs`: a module that imports only
 * `wasi_snapshot_preview1` runs with the WASI stdin/stdout codec. Any other import
 * (`shopify_function_v*`, unknown modules) selects a different or unsupported ABI.
 */
function requireWasiOnly(module) {
  const imports = WebAssembly.Module.imports(module);
  requireThat(imports.length > 0, "module has no " + WASI_MODULE + " imports");
  const foreign = imports.filter((entry) => entry.module !== WASI_MODULE);
  requireThat(
    foreign.length === 0,
    "non-WASI imports: " + foreign.map((entry) => entry.module + "." + entry.name).join(", "),
  );
  requireThat(
    imports.every((entry) => entry.kind === "function"),
    "non-function WASI import",
  );
  return imports;
}

function requireExports(module, targets) {
  const exported = WebAssembly.Module.exports(module);
  for (const target of targets) {
    requireThat(
      exported.some((entry) => entry.name === target.export && entry.kind === "function"),
      "missing WASM export " + target.export,
    );
  }
  requireThat(
    exported.some((entry) => entry.name === "memory" && entry.kind === "memory"),
    "missing WASM export memory",
  );
}

/** Shopify targets are `() -> ()` exports: no parameters and no result. */
function requireVoidExport(instance, symbol) {
  const fn = instance.exports[symbol];
  requireThat(
    typeof fn === "function" && fn.length === 0,
    symbol + " must be a () -> () export (takes parameters)",
  );
  requireThat(fn() === undefined, symbol + " must be a () -> () export (returns a value)");
}

/** Instantiates with inert WASI stubs (no start function runs) to read exported arities. */
function requireNoParams(module, targets) {
  const stubs = {};
  for (const entry of WebAssembly.Module.imports(module)) stubs[entry.name] = () => 0;
  const instance = new WebAssembly.Instance(module, { [WASI_MODULE]: stubs });
  for (const target of targets) {
    const fn = instance.exports[target.export];
    requireThat(
      typeof fn === "function" && fn.length === 0,
      target.export + " must be a () -> () export (takes parameters)",
    );
  }
}

export function checkWasm(errors = [], readBytes = (path) => readFileSync(resolve(root, path))) {
  for (const [feature, contract] of Object.entries(contracts)) {
    if (!contract["extensions.build"]) continue;
    const path = "extensions/shopify-" + feature + "/" + artifact;
    try {
      const bytes = readBytes(path);
      requireThat(bytes.length < MAX_BYTES, "exceeds strict <256 KiB budget");
      const module = new WebAssembly.Module(bytes);
      try {
        requireWasiOnly(module);
      } catch (error) {
        errors.push(path + ": " + error.message);
      }
      for (const target of contract["extensions.targeting"]) {
        try {
          requireExports(module, [target]);
          requireNoParams(module, [target]);
        } catch (error) {
          errors.push(path + ": " + error.message);
        }
      }
    } catch (error) {
      errors.push(path + ": " + error.message);
    }
  }
  return errors;
}

const EMPTY = '{"operations":[]}';
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Golden manifests are signed over the canonical (JavaScript) text, then spelled differently. */
function discountInput(rules, shown = rules) {
  const body = '{"version":1,"target":"shopify_function","rules":[' + rules + "]}";
  const manifest =
    '{"version":1,"target":"shopify_function","rules":[' +
    shown +
    '],"digest":"' +
    sha256(body) +
    '"}';
  const line =
    '{"id":"l1","quantity":3,"cost":{"amountPerQuantity":{"amount":"10.00","currencyCode":"USD"}},' +
    '"merchandise":{"__typename":"ProductVariant","id":"v1","product":{"id":"p1","hasTags":[],"inCollections":[]}}}';
  return (
    '{"discount":{"metafield":{"jsonValue":{"manifest":' +
    manifest +
    '}}},"cart":{"cost":{"subtotalAmount":{"amount":"30.00","currencyCode":"USD"}},' +
    '"deliveryGroups":[{"id":"g"}],"lines":[' +
    line +
    "]}}"
  );
}
const spend = (tier) =>
  '{"type":"tiered_spend","key":"t","currencyCode":"USD","discountClass":"order","tiers":[{"thresholdCents":1000,' +
  tier +
  '"label":"Save"}]}';
const shipping = '{"type":"free_shipping","key":"s","currencyCode":"USD","thresholdCents":1000}';
const percent = '"rewardType":"percent_discount","discountPercent":';

function transformInput(rules, currencyCode) {
  const currency = currencyCode === undefined ? "" : ',"currencyCode":"' + currencyCode + '"';
  const body = '{"rules":' + rules + currency + ',"schemaVersion":1,"tags":[]}';
  const money = (amount) => '{"amount":"' + amount + '","currencyCode":"USD"}';
  const line = (id, variant, amount) =>
    '{"id":"' +
    id +
    '","quantity":1,"cost":{"amountPerQuantity":' +
    money(amount) +
    ',"totalAmount":' +
    money(amount) +
    '},"merchandise":{"__typename":"ProductVariant","id":"' +
    variant +
    '","product":{"id":"p","hasTags":[]}}}';
  return (
    '{"cart":{"lines":[' +
    line("L1", "prot", "8.00") +
    "," +
    line("L2", "item", "100.20") +
    ']},"cartTransform":{"metafield":{"jsonValue":{"rules":' +
    rules +
    currency +
    ',"schemaVersion":1,"tags":[],"digest":"' +
    sha256(body) +
    '"}}}}'
  );
}
const update =
  '[{"type":"line_update","variantId":"prot","pricing":{"percentOfEligibleSubtotalBps":250}}]';
const merge = (extra) =>
  '[{"type":"lines_merge","parentVariantId":"p","title":"Pair","components":[{"variantId":"prot","quantity":1},' +
  '{"variantId":"item","quantity":1}],"fixedBundlePriceCents":500' +
  extra +
  "}]";

const SMOKE = {
  discounts: {
    cartLinesDiscountsGenerateRun: [
      ["unreadable", "{", EMPTY],
      ["empty", "", EMPTY],
      [
        // 10.000002 spelled with 19 digits must parse to the same double as in the digest.
        "noncanonical float",
        discountInput(
          spend(percent + "10.000002,") + "," + shipping,
          spend(percent + "10.00000200000000065,") + "," + shipping,
        ),
        '{"operations":[{"orderDiscountsAdd":{"selectionStrategy":"FIRST","candidates":[{"message":"Save","targets":[{"orderSubtotal":{"excludedCartLineIds":[]}}],"value":{"fixedAmount":{"amount":"3.00"}}}]}}]}',
      ],
      ["missing percent reward", discountInput(spend('"rewardType":"percent_discount",')), EMPTY],
      ["missing fixed reward", discountInput(spend('"rewardType":"fixed_discount",')), EMPTY],
    ],
    cartDeliveryOptionsDiscountsGenerateRun: [
      ["unreadable", "{", EMPTY],
      ["empty", "", EMPTY],
      [
        "free shipping",
        discountInput(
          spend(percent + "10.000002,") + "," + shipping,
          spend(percent + "10.00000200000000065,") + "," + shipping,
        ),
        '{"operations":[{"deliveryDiscountsAdd":{"selectionStrategy":"ALL","candidates":[{"message":"Free shipping","targets":[{"deliveryGroup":{"id":"g"}}],"value":{"percentage":{"value":"100.0"}}}]}}]}',
      ],
      ["missing percent reward", discountInput(spend('"rewardType":"percent_discount",')), EMPTY],
      ["missing fixed reward", discountInput(spend('"rewardType":"fixed_discount",')), EMPTY],
    ],
  },
  "cart-transform": {
    runCartTransform: [
      ["unreadable", "{", EMPTY],
      ["empty", "", EMPTY],
      [
        "line update",
        transformInput(update),
        '{"operations":[{"lineUpdate":{"cartLineId":"L1","price":{"adjustment":{"fixedPricePerUnit":{"amount":"2.51"}}}}}]}',
      ],
      [
        "valid merge",
        transformInput(merge(""), "USD"),
        '{"operations":[{"linesMerge":{"attributes":[],"cartLines":[{"cartLineId":"L1","quantity":1},{"cartLineId":"L2","quantity":1}],"parentVariantId":"p","price":{"percentageDecrease":{"value":"95.378927911275416"}},"title":"Pair"}}]}',
      ],
      // Minor-unit prices without a manifest currency never transform a cart.
      ["fixed-price merge without currency", transformInput(merge("")), EMPTY],
      ["merge in another currency", transformInput(merge(""), "KRW"), EMPTY],
      [
        // A parent priced below its fixed components is skipped; the protection update still runs.
        "failing line expand",
        transformInput(
          '[{"type":"line_expand","parentVariantId":"item","components":[{"merchandiseId":"a","quantity":1,"fixedUnitPriceCents":20000}]},' +
            update.slice(1),
          "USD",
        ),
        '{"operations":[{"lineUpdate":{"cartLineId":"L1","price":{"adjustment":{"fixedPricePerUnit":{"amount":"2.51"}}}}}]}',
      ],
      [
        "maxBundlesPerOrder 2001",
        transformInput(merge(',"maxBundlesPerOrder":2001'), "USD"),
        EMPTY,
      ],
    ],
  },
};

const EBADF = 8;
const EIO = 29;

/**
 * In-memory `wasi_snapshot_preview1` host shaped like `function-runner`'s WASI IO handler:
 * stdin carries the JSON input, stdout is captured, and the export is called as `() -> ()`
 * with no `_initialize` or `_start`. `readMax`/`writeMax` force partial reads and writes.
 */
function runWasiHost(module, symbol, text, options = {}) {
  const { readMax = Infinity, writeMax = Infinity, readErrno = 0, writeErrno = 0 } = options;
  const stdin = typeof text === "string" ? new TextEncoder().encode(text) : text;
  const stdout = [];
  let offset = 0;
  let memory;
  const view = () => new DataView(memory.buffer);
  const host = {
    fd_read(fd, iovs, count, nreadPtr) {
      iovs >>>= 0;
      count >>>= 0;
      nreadPtr >>>= 0;
      if (fd !== 0) return EBADF;
      if (readErrno) return readErrno;
      const dv = view();
      let total = 0;
      for (let i = 0; i < count; i++) {
        const ptr = dv.getUint32(iovs + 8 * i, true) >>> 0;
        const len = dv.getUint32(iovs + 8 * i + 4, true) >>> 0;
        const n = Math.min(len, readMax - total, stdin.length - offset);
        new Uint8Array(memory.buffer, ptr, n).set(stdin.subarray(offset, offset + n));
        offset += n;
        total += n;
        if (n < len) break;
      }
      dv.setUint32(nreadPtr, total, true);
      return 0;
    },
    fd_write(fd, iovs, count, nwrittenPtr) {
      iovs >>>= 0;
      count >>>= 0;
      nwrittenPtr >>>= 0;
      if (fd !== 1 && fd !== 2) return EBADF;
      if (writeErrno) return writeErrno;
      const dv = view();
      let total = 0;
      for (let i = 0; i < count; i++) {
        const ptr = dv.getUint32(iovs + 8 * i, true) >>> 0;
        const len = dv.getUint32(iovs + 8 * i + 4, true) >>> 0;
        const n = Math.min(len, writeMax - total);
        if (fd === 1) stdout.push(new Uint8Array(memory.buffer, ptr, n).slice());
        total += n;
        if (n < len) break;
      }
      dv.setUint32(nwrittenPtr, total, true);
      return 0;
    },
    environ_sizes_get(countPtr, sizePtr) {
      countPtr >>>= 0;
      sizePtr >>>= 0;
      view().setUint32(countPtr, 0, true);
      view().setUint32(sizePtr, 0, true);
      return 0;
    },
    environ_get: () => 0,
    clock_time_get(_id, _precision, ptr) {
      ptr >>>= 0;
      view().setBigUint64(ptr, 0n, true);
      return 0;
    },
    proc_exit(code) {
      throw new Error("guest called proc_exit(" + code + ")");
    },
  };
  const wasi = {};
  for (const entry of WebAssembly.Module.imports(module)) {
    wasi[entry.name] =
      host[entry.name] ??
      (() => {
        throw new Error("unsupported WASI call " + entry.name);
      });
  }
  const instance = new WebAssembly.Instance(module, { [WASI_MODULE]: wasi });
  memory = instance.exports.memory;
  requireVoidExport(instance, symbol);
  return new TextDecoder().decode(Buffer.concat(stdout));
}

/** Real Node `node:wasi` Preview 1 runtime, with stdin/stdout bound to temp file descriptors. */
function runNodeWasi(module, symbol, text) {
  const dir = mkdtempSync(join(tmpdir(), "convert-wasi-"));
  const fds = [];
  let output;
  let failure;
  try {
    const open = (name, flags) => {
      const fd = openSync(join(dir, name), flags);
      fds.push(fd);
      return fd;
    };
    writeFileSync(join(dir, "stdin"), text);
    const stdin = open("stdin", "r");
    const stdout = open("stdout", "w");
    const stderr = open("stderr", "w");
    const wasi = new WASI({ version: "preview1", stdin, stdout, stderr, returnOnExit: true });
    const instance = new WebAssembly.Instance(module, wasi.getImportObject());
    // The cdylib exports `_initialize`; Node's `initialize` runs it and binds memory.
    // function-runner skips it, which `runWasiHost` covers.
    wasi.initialize(instance);
    requireVoidExport(instance, symbol);
    output = readFileSync(join(dir, "stdout"), "utf8");
  } catch (error) {
    failure = { error };
  }
  // Every close and the directory removal run independently; a cleanup error only surfaces
  // when execution itself succeeded.
  const cleanup = [];
  for (const fd of fds) {
    try {
      closeSync(fd);
    } catch (error) {
      cleanup.push(error);
    }
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    cleanup.push(error);
  }
  if (failure) throw failure.error;
  if (cleanup.length)
    throw new AggregateError(cleanup, "node:wasi cleanup failed: " + cleanup[0].message);
  return output;
}

// Size and exports alone prove nothing about behavior. Run each isolated binary on real inputs,
// including the ones that previously trapped or parsed floats differently.
export function smokeWasm(errors = [], readBytes = (path) => readFileSync(resolve(root, path))) {
  for (const [feature, symbols] of Object.entries(SMOKE)) {
    const path = "extensions/shopify-" + feature + "/" + artifact;
    try {
      const module = new WebAssembly.Module(readBytes(path));
      requireWasiOnly(module);
      requireExports(
        module,
        Object.keys(symbols).map((name) => ({ export: name })),
      );
      const expect = (symbol, label, actual, expected) => {
        requireThat(actual === expected, symbol + " " + label + " returned " + actual);
      };
      for (const [symbol, cases] of Object.entries(symbols)) {
        for (const [label, input, expected] of cases) {
          expect(symbol, label, runWasiHost(module, symbol, input), expected);
          // Partial reads (17 bytes) and writes (13 bytes) prove the guest loops.
          expect(
            symbol,
            label + " (chunked 17/13)",
            runWasiHost(module, symbol, input, { readMax: 17, writeMax: 13 }),
            expected,
          );
          if (expected !== EMPTY)
            expect(symbol, label + " (node:wasi)", runNodeWasi(module, symbol, input), expected);
        }
        const [, golden, goldenOutput] = cases.find(([, , expected]) => expected !== EMPTY);
        expect(
          symbol,
          "fd_read EIO",
          runWasiHost(module, symbol, golden, { readErrno: EIO }),
          EMPTY,
        );
        // Trailing spaces keep the golden input valid JSON: exactly the cap is accepted,
        // one byte more is refused.
        const padded = (size) => {
          const raw = new TextEncoder().encode(golden);
          const bytes = new Uint8Array(size).fill(0x20);
          bytes.set(raw);
          return bytes;
        };
        expect(
          symbol,
          "stdin exactly 4 MiB",
          runWasiHost(module, symbol, padded(MAX_INPUT_BYTES)),
          goldenOutput,
        );
        expect(
          symbol,
          "stdin over 4 MiB",
          runWasiHost(module, symbol, padded(MAX_INPUT_BYTES + 1)),
          EMPTY,
        );
        // A failing stdout must neither hang nor trap the guest.
        expect(
          symbol,
          "fd_write EIO",
          runWasiHost(module, symbol, golden, { writeErrno: EIO }),
          "",
        );
      }
    } catch (error) {
      errors.push(path + ": " + error.message);
    }
  }
  return errors;
}

function argument(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

if (import.meta.main) {
  const readiness = process.argv.includes("--check-readiness");
  const errors = readiness ? checkReadiness() : verify();
  const wasm = process.argv.includes("--check-wasm");
  if (wasm) {
    checkWasm(errors);
    smokeWasm(errors);
  }
  const devConfig = process.argv.includes("--dev-config") ? argument("--dev-config") : undefined;
  if (process.argv.includes("--dev-config")) {
    if (!devConfig) errors.push("--dev-config: missing path");
    else {
      try {
        errors.push(
          ...checkDevConfig(readFileSync(resolve(devConfig), "utf8")).map(
            (e) => devConfig + ": " + e,
          ),
        );
      } catch {
        errors.push(devConfig + ": unreadable");
      }
    }
  }
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else
    console.log(
      [
        "Shopify 2026-10 source contracts passed (4 extensions).",
        readiness
          ? "Runtime bindings, Admin reconciler, session-token auth and 6-scope parity passed."
          : "",
        devConfig ? "Dev config " + devConfig + " passed." : "",
        wasm
          ? "WASM sizes, WASI imports, exports and live WASI smoke calls passed."
          : "Use --check-wasm before release.",
      ]
        .filter(Boolean)
        .join(" "),
    );
}
