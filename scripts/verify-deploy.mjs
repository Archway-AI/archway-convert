// Single-source deployment and preflight verifier for Archway Convert.
//
// Modes:
//   --static                         CI/local contract check (wired into pnpm verify:static)
//   --admin [--admin-dist <dir>]     Verify built admin routes-manifest basePath, BUILD_ID,
//           [--base-path <path>]     dist/cache writability, and optional service UID/GID ownership
//           [--expected-uid <uid>]
//           [--expected-gid <gid>]
//   --db    [--migrations-dir <dir>] Delegate read-only PG18 verification to packages/db/dist/cli.js
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAdminDist } from "../apps/admin/src/runtime-preflight.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseOptionalInt(flag, raw) {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} requires a non-negative integer`);
  }
  return Number(raw);
}

function parseArgs(argv) {
  const opts = {
    staticMode: false,
    adminMode: false,
    dbMode: false,
    adminDist: join(ROOT, "apps/admin/dist"),
    basePath: process.env.CONVERT_ADMIN_BASE_PATH,
    expectedUid: undefined,
    expectedGid: undefined,
    migrationsDir: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--static") {
      opts.staticMode = true;
    } else if (arg === "--admin") {
      opts.adminMode = true;
    } else if (arg === "--db") {
      opts.dbMode = true;
    } else if (arg === "--admin-dist") {
      const next = argv[++i];
      if (!next) throw new Error("--admin-dist requires a path");
      opts.adminDist = resolve(next);
    } else if (arg === "--base-path") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--base-path requires a value");
      opts.basePath = next;
    } else if (arg === "--expected-uid") {
      opts.expectedUid = parseOptionalInt("--expected-uid", argv[++i]);
    } else if (arg === "--expected-gid") {
      opts.expectedGid = parseOptionalInt("--expected-gid", argv[++i]);
    } else if (arg === "--migrations-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--migrations-dir requires a path");
      opts.migrationsDir = resolve(next);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!opts.help && !opts.staticMode && !opts.adminMode && !opts.dbMode) {
    opts.adminMode = true;
  }
  return opts;
}

function runStaticChecks() {
  const violations = [];
  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  for (const scriptName of ["db:migrate", "db:verify", "deploy:verify", "deploy:check"]) {
    if (!rootPkg.scripts?.[scriptName]) {
      violations.push(
        `package.json: missing required operational script "${scriptName}" (use @archwayai/convert-db CLI / scripts/verify-deploy.mjs instead of ad-hoc root scripts)`,
      );
    }
  }

  // Prove the built DB CLI resolves `pg` cleanly when invoked from the repository root under pnpm strict hoisting.
  const dbCliPath = join(ROOT, "packages/db/dist/cli.js");
  if (!existsSync(dbCliPath)) {
    violations.push(
      "packages/db/dist/cli.js: missing built DB CLI; run pnpm --filter @archwayai/convert-db build",
    );
  } else {
    const cliProbe = spawnSync(process.execPath, [dbCliPath, "--help"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    if (cliProbe.status !== 0) {
      violations.push(
        `packages/db/dist/cli.js: failed to execute from repository root (exit ${cliProbe.status}): ${(cliProbe.stderr || cliProbe.stdout).trim()}`,
      );
    }
  }

  // Ensure apps/admin/next.config.mjs enforces basePath and dist/cache preflight on production start.
  const nextConfig = readFileSync(join(ROOT, "apps/admin/next.config.mjs"), "utf8");
  if (!nextConfig.includes("PHASE_PRODUCTION_SERVER") || !nextConfig.includes("verifyAdminDist")) {
    violations.push(
      "apps/admin/next.config.mjs: must invoke verifyAdminDist during PHASE_PRODUCTION_SERVER (prevents basePath mismatch and unwritable dist/cache at startup)",
    );
  }

  // Ensure apps/admin/Dockerfile aligns build/runtime CONVERT_ADMIN_BASE_PATH, dist ownership, and healthcheck.
  const adminDockerfile = readFileSync(join(ROOT, "apps/admin/Dockerfile"), "utf8");
  if (!adminDockerfile.includes("ARG CONVERT_ADMIN_BASE_PATH")) {
    violations.push(
      "apps/admin/Dockerfile: must declare ARG CONVERT_ADMIN_BASE_PATH so subpath builds match runtime",
    );
  }
  if (!adminDockerfile.includes("--chown=node:node")) {
    violations.push(
      "apps/admin/Dockerfile: must COPY apps/admin/dist with --chown=node:node so USER node can write dist/cache",
    );
  }
  if (!adminDockerfile.includes("apps/admin/src/runtime-preflight.ts")) {
    violations.push(
      "apps/admin/Dockerfile: must copy apps/admin/src/runtime-preflight.ts into the runtime image",
    );
  }
  if (
    !adminDockerfile.includes("CONVERT_ADMIN_BASE_PATH") ||
    !adminDockerfile.includes("/api/health")
  ) {
    violations.push(
      "apps/admin/Dockerfile: HEALTHCHECK must include CONVERT_ADMIN_BASE_PATH before /api/health",
    );
  }

  // If apps/admin/dist already exists (as during pnpm verify:static after pnpm build), verify it too.
  const builtAdminDist = join(ROOT, "apps/admin/dist");
  if (existsSync(join(builtAdminDist, "routes-manifest.json"))) {
    try {
      verifyAdminDist({
        distDir: builtAdminDist,
        configuredBasePath: process.env.CONVERT_ADMIN_BASE_PATH,
        checkWritableCache: process.env.CONVERT_ADMIN_READONLY_DIST !== "1",
        requireBuildId: true,
      });
    } catch (error) {
      violations.push(`apps/admin/dist: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`DEPLOY CONTRACT VIOLATION: ${violation}`);
    }
    process.exit(1);
  }
  console.log("deploy contracts ok");
}

function runDbVerify(migrationsDir) {
  const dbCliPath = join(ROOT, "packages/db/dist/cli.js");
  if (!existsSync(dbCliPath)) {
    console.error(
      "DEPLOY VERIFY FAILED: packages/db/dist/cli.js is missing; run pnpm --filter @archwayai/convert-db build",
    );
    process.exit(1);
  }
  const args = [dbCliPath, "verify"];
  if (migrationsDir) args.push("--migrations-dir", migrationsDir);
  const run = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (run.status !== 0) {
    process.exit(run.status ?? 1);
  }
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/verify-deploy.mjs [--static] [--admin [--admin-dist <dir>] [--base-path <path>] [--expected-uid <uid>] [--expected-gid <gid>]] [--db [--migrations-dir <dir>]]",
    );
    process.exit(0);
  }
  if (opts.staticMode) {
    runStaticChecks();
  }
  if (opts.adminMode) {
    const result = verifyAdminDist({
      distDir: opts.adminDist,
      configuredBasePath: opts.basePath,
      checkWritableCache: process.env.CONVERT_ADMIN_READONLY_DIST !== "1",
      requireBuildId: true,
      expectedUid: opts.expectedUid,
      expectedGid: opts.expectedGid,
    });
    console.log(JSON.stringify({ ok: true, check: "admin", ...result }));
  }
  if (opts.dbMode) {
    runDbVerify(opts.migrationsDir);
  }
} catch (error) {
  console.error(`DEPLOY VERIFY FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
