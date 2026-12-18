import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FORBIDDEN_CLIENT_BRAND_RE } from "./client-brand.mjs";

const root = resolve(import.meta.dirname, "..");
const version = "2026-10";
const origin = "https://convert.example.com";
const uri = "/v1/webhooks/shopify";
const artifact = "target/wasm32-unknown-unknown/release/convert_kernel.wasm";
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
  build: [{ automatically_update_urls_on_dev: false, include_config_on_deploy: true }],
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
          "cargo build --locked -p convert-kernel --release --target wasm32-unknown-unknown --target-dir target --no-default-features --features " +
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
        export: "handleShouldRender",
      },
      {
        target: "Checkout::PostPurchase::Render",
        module: "./src/index.ts",
        export: "createPostPurchaseController",
      },
    ],
  ),
};

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}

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
    for (const target of tables["extensions.targeting"]) {
      if (target.input_query) check(base + target.input_query, checkQuery);
      check(base + (target.module ?? "src/index.ts").replace(/^\.\//, ""), (source) => {
        if (target.export) {
          const symbol = target.export;
          requireThat(
            new RegExp("^export (?:async )?function " + symbol + "[<(]", "m").test(
              source.replace(/\/\*[\s\S]*?\*\//g, ""),
            ),
            "missing export " + symbol,
          );
        } else {
          const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "");
          const binding = /^export \{ (\w+) as default \} from "\.\/controller\.ts";$/m.exec(
            stripped,
          );
          const expected = {
            "./src/checkout.ts": "mountCheckout",
            "./src/thank-you.ts": "mountThankYou",
            "./src/order-status.ts": "mountOrderStatus",
          }[target.module];
          requireThat(binding?.[1] === expected, "expected default export " + expected);
          check(base + "src/controller.ts", (controller) =>
            requireThat(
              new RegExp("^export const " + expected + " =", "m").test(
                controller.replace(/\/\*[\s\S]*?\*\//g, ""),
              ),
              "missing export " + binding[1],
            ),
          );
        }
      });
    }
    if (tables["extensions.build"]) {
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
  return errors;
}

export function checkWasm(errors = [], readBytes = (path) => readFileSync(resolve(root, path))) {
  for (const [feature, contract] of Object.entries(contracts)) {
    if (!contract["extensions.build"]) continue;
    const path = "extensions/shopify-" + feature + "/" + artifact;
    try {
      const bytes = readBytes(path);
      requireThat(bytes.length < 256 * 1024, "exceeds strict <256 KiB budget");
      const symbols = WebAssembly.Module.exports(new WebAssembly.Module(bytes))
        .filter((entry) => entry.kind === "function")
        .map((entry) => entry.name);
      for (const target of contract["extensions.targeting"]) {
        if (!symbols.includes(target.export))
          errors.push(path + ": missing WASM export " + target.export);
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

function transformInput(rules) {
  const body = '{"rules":' + rules + ',"schemaVersion":1,"tags":[]}';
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
      ["valid merge", transformInput(merge("")), null],
      ["maxBundlesPerOrder 2001", transformInput(merge(',"maxBundlesPerOrder":2001')), EMPTY],
    ],
  },
};

/** Calls `symbol(ptr, len)` through the module's own allocator and returns the JSON text. */
function invoke(exports, symbol, text) {
  const bytes = new TextEncoder().encode(text);
  const pointer = bytes.length ? exports.alloc(bytes.length) : 0;
  if (bytes.length) new Uint8Array(exports.memory.buffer, pointer, bytes.length).set(bytes);
  const packed = exports[symbol](pointer, bytes.length);
  const resultPointer = Number(packed >> 32n);
  const resultLength = Number(packed & 0xffff_ffffn);
  const result = new TextDecoder().decode(
    new Uint8Array(exports.memory.buffer, resultPointer, resultLength).slice(),
  );
  exports.dealloc(resultPointer, resultLength);
  if (bytes.length) exports.dealloc(pointer, bytes.length);
  return result;
}

// Size and exports alone prove nothing about behavior. Run each isolated binary on real inputs,
// including the ones that previously trapped or parsed floats differently.
export function smokeWasm(errors = [], readBytes = (path) => readFileSync(resolve(root, path))) {
  for (const [feature, symbols] of Object.entries(SMOKE)) {
    const path = "extensions/shopify-" + feature + "/" + artifact;
    try {
      const { exports } = new WebAssembly.Instance(new WebAssembly.Module(readBytes(path)), {});
      for (const name of ["alloc", "dealloc", "memory"])
        requireThat(name in exports, "missing WASM export " + name);
      for (const [symbol, cases] of Object.entries(symbols)) {
        for (const [label, input, expected] of cases) {
          const actual = invoke(exports, symbol, input);
          if (expected === null)
            requireThat(actual !== EMPTY, symbol + " " + label + " produced no operations");
          else requireThat(actual === expected, symbol + " " + label + " returned " + actual);
        }
      }
    } catch (error) {
      errors.push(path + ": " + error.message);
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors = verify();
  const wasm = process.argv.includes("--check-wasm");
  if (wasm) {
    checkWasm(errors);
    smokeWasm(errors);
  }
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else
    console.log(
      "Shopify 2026-10 source contracts passed (4 extensions). " +
        (wasm
          ? "WASM sizes, exports and live smoke calls passed."
          : "Use --check-wasm before release."),
    );
}
