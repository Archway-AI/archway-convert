import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyAdminDist } from "../src/runtime-preflight";

function makeFakeDist(basePath: string, { withCache = true, withBuildId = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "convert-admin-preflight-"));
  writeFileSync(join(dir, "routes-manifest.json"), JSON.stringify({ basePath }), "utf8");
  if (withBuildId) writeFileSync(join(dir, "BUILD_ID"), "test-build-id\n", "utf8");
  if (withCache) mkdirSync(join(dir, "cache"));
  return dir;
}

describe("verifyAdminDist runtime & deploy preflight", () => {
  it("accepts a matching basePath with a writable dist/cache", () => {
    const distDir = makeFakeDist("/modules/convert");
    try {
      const result = verifyAdminDist({
        distDir,
        configuredBasePath: "/modules/convert",
        requireBuildId: true,
      });
      expect(result.basePath).toBe("/modules/convert");
      expect(result.cacheTarget).toBe(join(distDir, "cache"));
    } finally {
      rmSync(distDir, { recursive: true, force: true });
    }
  });

  it("rejects a build made for root when CONVERT_ADMIN_BASE_PATH is /modules/convert", () => {
    const distDir = makeFakeDist("");
    try {
      expect(() =>
        verifyAdminDist({
          distDir,
          configuredBasePath: "/modules/convert",
          requireBuildId: true,
        }),
      ).toThrow(/Build again with the same value/);
    } finally {
      rmSync(distDir, { recursive: true, force: true });
    }
  });

  it("rejects an unwritable apps/admin/dist/cache directory with an actionable chown fix", () => {
    const distDir = makeFakeDist("/modules/convert");
    const cacheDir = join(distDir, "cache");
    try {
      chmodSync(cacheDir, 0o555);
      // Root bypasses POSIX mode checks; skip the mode assertion only if running as uid 0.
      if (process.getuid?.() !== 0) {
        expect(() =>
          verifyAdminDist({
            distDir,
            configuredBasePath: "/modules/convert",
            checkWritableCache: true,
          }),
        ).toThrow(/is not writable[\s\S]*chown -R/);
      }
      // Opting out for intentionally read-only filesystems skips the write check.
      expect(() =>
        verifyAdminDist({
          distDir,
          configuredBasePath: "/modules/convert",
          checkWritableCache: false,
        }),
      ).not.toThrow();
    } finally {
      chmodSync(cacheDir, 0o755);
      rmSync(distDir, { recursive: true, force: true });
    }
  });

  it("rejects unexpected service UID/GID ownership on dist/cache before restart", () => {
    const distDir = makeFakeDist("/modules/convert");
    try {
      const currentUid = process.getuid?.() ?? 0;
      expect(() =>
        verifyAdminDist({
          distDir,
          configuredBasePath: "/modules/convert",
          expectedUid: currentUid + 1,
        }),
      ).toThrow(/owned by uid=[\s\S]*chown -R/);
    } finally {
      rmSync(distDir, { recursive: true, force: true });
    }
  });
});
