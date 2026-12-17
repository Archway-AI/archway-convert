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

it("keeps the compiled promo controller below 15 KiB with only local browser helpers", () => {
  const path = join(import.meta.dirname, "../dist/core/promo-kit.js");
  const bytes = readFileSync(path);
  expect(bytes.byteLength).toBeLessThan(15 * 1024);
  const js = bytes.toString("utf8");
  expect(js).not.toMatch(/\b(?:process|Buffer|crypto|require)\b/);
  for (const { fileName } of ts.preProcessFile(js, true, true).importedFiles)
    expect(["./money.js", "./cart.js", "./progress-bar.js"]).toContain(fileName);
});

/** Gzip level 9 of the files concatenated in a stable order: the wire size of shipping them as one bundle. */
function gzippedBytes(dir: string, only?: string): number {
  const names = only
    ? [only]
    : readdirSync(dir)
        .filter((name) => name.endsWith(".js"))
        .toSorted();
  const joined = Buffer.concat(names.map((name) => readFileSync(join(dir, name))));
  return gzipSync(joined, { level: 9 }).byteLength;
}

// Measured at 5.1 / 15.3 / 8.3 KiB gzipped when these budgets were set; each keeps roughly 25-30% headroom.
it("keeps gzipped wire size within budget for every entry point", () => {
  const dist = join(import.meta.dirname, "../dist");
  expect(gzippedBytes(join(dist, "core"), "promo-kit.js")).toBeLessThan(6.5 * 1024);
  expect(gzippedBytes(join(dist, "core"))).toBeLessThan(20 * 1024);
  expect(gzippedBytes(join(dist, "react"))).toBeLessThan(11 * 1024);
  expect(gzippedBytes(dist, "index.js")).toBeLessThan(1024);
});
