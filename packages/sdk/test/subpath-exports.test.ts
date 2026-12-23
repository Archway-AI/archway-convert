import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const pkgDir = join(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
  exports: Record<string, { types: string; import: string }>;
};

it("exposes the opt-in feature subpaths", () => {
  expect(Object.keys(pkg.exports)).toEqual(
    expect.arrayContaining([
      "./review-proof",
      "./review-proof/react",
      "./onsite-survey",
      "./onsite-survey/react",
      "./configurable",
      "./quiz",
      "./quiz/react",
    ]),
  );
});

it("points every export at a built module and its declarations", () => {
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    expect(existsSync(join(pkgDir, target.import)), `${subpath} import`).toBe(true);
    expect(existsSync(join(pkgDir, target.types)), `${subpath} types`).toBe(true);
  }
});
