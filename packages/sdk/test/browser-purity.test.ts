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
