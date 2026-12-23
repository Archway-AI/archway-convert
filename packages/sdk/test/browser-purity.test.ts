import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import ts from "typescript";
import { expect, it } from "vitest";
it("ships browser ESM across every entry point", () => {
  const dist = join(import.meta.dirname, "../dist");
  const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((path) =>
    path.endsWith(".js"),
  );
  expect(files).toEqual(expect.arrayContaining(["index.js", "core/index.js", "react/index.js"]));
  for (const path of files) {
    const js = readFileSync(join(dist, path), "utf8");
    expect(js, path).not.toMatch(/node:|\brequire\s*\(/);
    for (const { fileName } of ts.preProcessFile(js, true, true).importedFiles)
      expect(builtinModules, path).not.toContain(fileName);
    if (path.startsWith("react/")) expect(js, path).toMatch(/^"use client";/);
    else
      expect(js, path).not.toMatch(
        /['"](?:react(?:\/|['"])|.*\/react\/|@archwayai\/convert-rules-engine(?!\/(?:types|evaluator)['"]))/,
      );
  }
});

// 15.5 KiB after Wave S3B (M-10) added public-host, dot-segment and lead-reward validation; was 15 KiB.
it("keeps the compiled promo controller below 16 KiB with only local browser helpers", () => {
  const path = join(import.meta.dirname, "../dist/core/promo-kit.js");
  const bytes = readFileSync(path);
  expect(bytes.byteLength).toBeLessThan(16 * 1024);
  const js = bytes.toString("utf8");
  expect(js).not.toMatch(/\b(?:process|Buffer|crypto|require)\b/);
  for (const { fileName } of ts.preProcessFile(js, true, true).importedFiles)
    expect(["./money.js", "./cart.js", "./progress-bar.js"]).toContain(fileName);
});

/**
 * Modules shipped only through their own opt-in subpath (`./review-proof`, `./onsite-survey`, `./configurable`,
 * `./quiz` and their `/react` twins). They are not reachable from the root, core or react entries, so the
 * per-directory budgets below leave them out and each one gets its own budget instead.
 */
const OPT_IN_SUBPATH_MODULES = new Set([
  "review-proof.js",
  "onsite-survey.js",
  "configurable-pack.js",
  "quiz.js",
]);

/** Sum of level-9 gzipped sizes for each emitted ESM file independently (matching separate module delivery). */
function gzippedBytes(dir: string, only?: string): number {
  const names = only
    ? [only]
    : readdirSync(dir)
        .filter((name) => name.endsWith(".js") && !OPT_IN_SUBPATH_MODULES.has(name))
        .toSorted();
  return names.reduce(
    (total, name) => total + gzipSync(readFileSync(join(dir, name)), { level: 9 }).byteLength,
    0,
  );
}

// Measured at 5.1 / 19.2 / 10.4 KiB summed per-module gzipped (level 9) when these budgets were set. Wave S3B (M-10)
// API response, URL and candidate allowlist validation brought core to 20.2 KiB, so its budget is now 21 KiB.
it("keeps gzipped wire size within budget for every entry point", () => {
  const dist = join(import.meta.dirname, "../dist");
  expect(gzippedBytes(join(dist, "core"), "promo-kit.js")).toBeLessThan(6.5 * 1024);
  expect(gzippedBytes(join(dist, "core"))).toBeLessThan(21 * 1024);
  expect(gzippedBytes(join(dist, "react"))).toBeLessThan(11 * 1024);
  expect(gzippedBytes(dist, "index.js")).toBeLessThan(1024);
});

// Measured at 0.7 / 1.8 / 2.1 / 2.3 KiB (core) and 0.4 / 1.3 / 2.0 KiB (react) when these budgets were set.
it("keeps every opt-in subpath module within its own gzip budget and off the root entries", () => {
  const dist = join(import.meta.dirname, "../dist");
  for (const name of OPT_IN_SUBPATH_MODULES) {
    expect(gzippedBytes(join(dist, "core"), name), `core/${name}`).toBeLessThan(3 * 1024);
  }
  for (const name of ["review-proof.js", "onsite-survey.js", "quiz.js"]) {
    expect(gzippedBytes(join(dist, "react"), name), `react/${name}`).toBeLessThan(3 * 1024);
  }
  const rootGraphs = [
    ...importGraph(join(dist, "index.js")),
    ...importGraph(join(dist, "core/index.js")),
    ...importGraph(join(dist, "react/index.js")),
  ];
  for (const file of rootGraphs) {
    expect(OPT_IN_SUBPATH_MODULES.has(file.split("/").at(-1) ?? ""), file).toBe(false);
  }
});

/** Every module reachable from a public entry through relative imports. */
function importGraph(entry: string): string[] {
  const seen = new Set<string>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const js = readFileSync(file, "utf8");
    for (const { fileName } of ts.preProcessFile(js, true, true).importedFiles) {
      if (fileName.startsWith(".")) stack.push(join(file, "..", fileName));
    }
  }
  return [...seen].toSorted();
}

/** Level-9 gzip of the modules concatenated, as a bundler would ship them. */
const bundleGzipBytes = (files: readonly string[]): number =>
  gzipSync(files.map((file) => readFileSync(file, "utf8")).join("\n"), { level: 9 }).byteLength;

// Measured at ~15.3 KiB (core graph) and ~8.3 KiB (react-only modules) when these budgets were set.
it("keeps the public core and react import graphs within their gzip bundle budgets", () => {
  const dist = join(import.meta.dirname, "../dist");
  const core = importGraph(join(dist, "core/index.js"));
  const react = importGraph(join(dist, "react/index.js"));
  const reactOnly = react.filter((file) => !file.startsWith(join(dist, "core") + "/"));
  expect(core.length).toBeGreaterThan(5);
  expect(reactOnly.length).toBeGreaterThan(3);
  expect(bundleGzipBytes(core), "@archway/convert-sdk/core").toBeLessThanOrEqual(25 * 1024);
  // The react layer on top of the shared core it imports.
  expect(
    bundleGzipBytes(reactOnly),
    "@archway/convert-sdk/react (react modules)",
  ).toBeLessThanOrEqual(15 * 1024);
  expect(bundleGzipBytes(react), "@archway/convert-sdk/react (whole graph)").toBeLessThanOrEqual(
    40 * 1024,
  );
});
