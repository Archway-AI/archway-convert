import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { requireBasePath, requireBuiltBasePath } from "./base-path.ts";

export interface VerifyAdminDistOptions {
  readonly distDir: string;
  readonly configuredBasePath: string | undefined;
  readonly checkWritableCache?: boolean | undefined;
  readonly requireBuildId?: boolean | undefined;
  readonly expectedUid?: number | undefined;
  readonly expectedGid?: number | undefined;
}

export interface VerifyAdminDistResult {
  readonly basePath: string;
  readonly distDir: string;
  readonly cacheTarget: string;
}

/**
 * Verifies that a built `@archwayai/convert-admin` output directory (`distDir: "dist"`) matches
 * the runtime `CONVERT_ADMIN_BASE_PATH` and that its cache directory (`dist/cache`, or `dist`
 * before Next creates `cache`) is writable (and optionally owned by the expected service UID/GID).
 *
 * Shared by `apps/admin/next.config.mjs` (startup fail-closed guard) and `scripts/verify-deploy.mjs`.
 */
export function verifyAdminDist({
  distDir,
  configuredBasePath,
  checkWritableCache = true,
  requireBuildId = false,
  expectedUid,
  expectedGid,
}: VerifyAdminDistOptions): VerifyAdminDistResult {
  const normalizedBasePath = requireBasePath(configuredBasePath);
  const manifestPath = join(distDir, "routes-manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Missing ${manifestPath}. Build the admin first with CONVERT_ADMIN_BASE_PATH=${JSON.stringify(normalizedBasePath)} pnpm --filter @archwayai/convert-admin build.`,
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { basePath?: unknown };
  requireBuiltBasePath(normalizedBasePath, manifest.basePath);

  if (requireBuildId) {
    const buildIdPath = join(distDir, "BUILD_ID");
    if (!existsSync(buildIdPath)) {
      throw new Error(`Missing ${buildIdPath}. Rebuild @archwayai/convert-admin before deploying.`);
    }
  }

  const cacheDir = join(distDir, "cache");
  const cacheTarget = existsSync(cacheDir) ? cacheDir : distDir;

  if (checkWritableCache) {
    try {
      accessSync(cacheTarget, constants.W_OK | constants.X_OK);
    } catch {
      throw new Error(
        `Admin Next.js cache directory ${cacheTarget} is not writable by the current user (uid=${process.getuid?.() ?? "unknown"}). ` +
          `Fix ownership before starting the service (for example: chown -R <service-user>:<service-group> ${distDir}), ` +
          `or set CONVERT_ADMIN_READONLY_DIST=1 only on intentionally read-only filesystems.`,
      );
    }
  }

  if (expectedUid !== undefined || expectedGid !== undefined) {
    const stat = statSync(cacheTarget);
    if (expectedUid !== undefined && stat.uid !== expectedUid) {
      throw new Error(
        `Admin cache directory ${cacheTarget} is owned by uid=${stat.uid}, expected uid=${expectedUid}. ` +
          `Run chown -R ${expectedUid}${expectedGid !== undefined ? `:${expectedGid}` : ""} ${distDir} before restarting the service.`,
      );
    }
    if (expectedGid !== undefined && stat.gid !== expectedGid) {
      throw new Error(
        `Admin cache directory ${cacheTarget} is owned by gid=${stat.gid}, expected gid=${expectedGid}. ` +
          `Run chown -R ${expectedUid ?? stat.uid}:${expectedGid} ${distDir} before restarting the service.`,
      );
    }
  }

  return {
    basePath: normalizedBasePath,
    distDir,
    cacheTarget,
  };
}
