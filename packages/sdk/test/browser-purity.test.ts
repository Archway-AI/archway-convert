import { readFileSync, readdirSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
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
