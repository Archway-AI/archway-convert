import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SCRIPT = join(REPO_ROOT, "scripts/check-boundaries.mjs");

describe("scripts/check-boundaries.mjs admin subpath & App Bridge invariants", () => {
  it("passes on the current repository", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("boundaries ok");
  });

  it("rejects raw fetch(), raw root-relative <a>/form actions, and proxy.ts missing '/' matcher", () => {
    const dir = mkdtempSync(join(tmpdir(), "convert-admin-boundaries-"));
    try {
      mkdirSync(join(dir, "app/config"), { recursive: true });
      writeFileSync(
        join(dir, "app/config/bad-client.tsx"),
        `export async function badSubmit() {
           await fetch("/api/config/plan", { method: "POST" });
           const form = document.createElement("form");
           form.action = "/auth/sign-out";
           return <a href="/rulesets">Rulesets</a>;
         }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "proxy.ts"),
        `export const config = { matcher: ["/((?!_next/static).*)"] };\n`,
        "utf8",
      );

      const run = spawnSync(process.execPath, [SCRIPT, "--admin-src", dir], { encoding: "utf8" });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("use adminFetch() from apps/admin/src/app/admin-fetch.ts");
      expect(run.stderr).toContain("use WorkspaceLink or adminApiPath()");
      expect(run.stderr).toContain("wrap the path with adminApiPath()");
      expect(run.stderr).toContain('config.matcher must include "/"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
