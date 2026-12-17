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
