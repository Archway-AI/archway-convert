import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const script = join(import.meta.dirname, "../../../scripts/check-perf-budgets.mjs");

it("fails the perf budget gate when dist/core has no .js files instead of passing at 0 bytes", () => {
  const empty = mkdtempSync(join(tmpdir(), "convert-sdk-core-"));
  try {
    const run = spawnSync(process.execPath, [script, "--json", "--sdk-core", empty], {
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    const report = JSON.parse(run.stdout) as {
      passed: boolean;
      errors: string[];
      budgets: { name: string }[];
    };
    expect(report.passed).toBe(false);
    expect(report.errors).toContainEqual(expect.stringContaining("has no .js files"));
    expect(report.budgets.map((row) => row.name)).not.toContain(
      "@archway/convert-sdk core ESM (raw)",
    );
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}, 60_000);
