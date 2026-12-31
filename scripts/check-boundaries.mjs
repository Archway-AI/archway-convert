// Mechanical package boundary & merchant-generic OSS checks, enforced on every PR.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildAgentPackManifest, renderManifest, scanAgentPack } from "./agent-pack-manifest.mjs";
import { FORBIDDEN_CLIENT_BRAND_RE } from "./client-brand.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const adminSrcFlagIndex = process.argv.indexOf("--admin-src");
const ADMIN_SRC =
  adminSrcFlagIndex === -1
    ? join(ROOT, "apps/admin/src")
    : resolve(process.argv[adminSrcFlagIndex + 1] ?? "");

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(
      /(^|[^:\\])\/\/[^\n]*/g,
      (match, prefix) => prefix + " ".repeat(match.length - prefix.length),
    );
}

function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function hasBoundaryException(lines, lineNum) {
  const current = lines[lineNum - 1] ?? "";
  const previous = lines[lineNum - 2] ?? "";
  return /\bboundaries-allow:/.test(current) || /\bboundaries-allow:/.test(previous);
}

function* walkFiles(dir, extensions) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      yield* walkFiles(full, extensions);
    } else if (extensions.some((ext) => name.endsWith(ext))) {
      yield full;
    }
  }
}

function extractImportSpecifiers(source) {
  const found = [];
  for (const m of source.matchAll(
    /(?:^|\n)\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/g,
  )) {
    found.push(m[1]);
  }
  for (const m of source.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) {
    found.push(m[1]);
  }
  for (const m of source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) {
    found.push(m[1]);
  }
  for (const m of source.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
    found.push(m[1]);
  }
  if (/\bcreateRequire\s*\(/.test(source)) {
    found.push("node:module#createRequire");
  }
  for (const m of source.matchAll(/\bgetBuiltinModule\(\s*["']([^"']+)["']\s*\)/g)) {
    found.push(`node:${m[1]}`);
  }
  return found;
}

const violations = [];

// 1. packages/rules-engine/src must remain pure (zero DB, zero HTTP, zero third-party deps).
//    evaluator.ts and types.ts must have ZERO Node builtins so browser SDKs can import them directly.
for (const file of walkFiles(join(ROOT, "packages/rules-engine/src"), [".ts"])) {
  const rel = relative(ROOT, file).split("\\").join("/");
  const src = readFileSync(file, "utf8");
  for (const spec of extractImportSpecifiers(src)) {
    if (spec.startsWith(".")) continue;
    if (rel === "packages/rules-engine/src/bucketing.ts" && spec === "node:crypto") continue;
    if (rel === "packages/rules-engine/src/node-wasm.ts" && spec === "node:fs") continue;
    violations.push(`${rel}: forbidden import "${spec}" (rules-engine must stay pure)`);
  }
}

// 2. packages/db/src must not import config or rules-engine (layered dependency direction).
for (const file of walkFiles(join(ROOT, "packages/db/src"), [".ts"])) {
  const rel = relative(ROOT, file).split("\\").join("/");
  const src = readFileSync(file, "utf8");
  for (const spec of extractImportSpecifiers(src)) {
    if (spec.startsWith(".") || spec === "pg" || spec.startsWith("node:")) continue;
    violations.push(`${rel}: forbidden import "${spec}" (db layer imports only pg and node:*)`);
  }
}

// 3. Pure config files must never import pg or convert-db.
for (const pureFile of [
  "schema.ts",
  "canonical.ts",
  "diff.ts",
  "envelope-v1.ts",
  "mcp-manifest.ts",
  "survey-delivery.ts",
]) {
  const full = join(ROOT, "packages/config/src", pureFile);
  const rel = relative(ROOT, full).split("\\").join("/");
  const src = readFileSync(full, "utf8");
  for (const spec of extractImportSpecifiers(src)) {
    if (spec === "pg" || spec === "@archwayai/convert-db") {
      violations.push(`${rel}: pure config module may not import "${spec}"`);
    }
  }
}

// 4. packages/sdk/src must stay 100% browser-pure (zero Node builtins, zero DB/config/host imports).
for (const file of walkFiles(join(ROOT, "packages/sdk/src"), [".ts", ".tsx"])) {
  const rel = relative(ROOT, file).split("\\").join("/");
  const src = readFileSync(file, "utf8");
  for (const spec of extractImportSpecifiers(src)) {
    if (
      spec.startsWith("node:") ||
      spec === "pg" ||
      spec === "@archwayai/convert-db" ||
      spec === "@archwayai/convert-config" ||
      spec === "@archwayai/convert-host"
    ) {
      violations.push(`${rel}: browser SDK may not import "${spec}"`);
    }
  }
}

// 5. Shopify UI & Post-Purchase extension sources must remain runtime-pure (zero Node builtins or DB/config imports).
for (const ext of ["shopify-checkout-ui", "shopify-post-purchase"]) {
  for (const file of walkFiles(join(ROOT, "extensions", ext, "src"), [".ts", ".tsx"])) {
    const rel = relative(ROOT, file).split("\\").join("/");
    const src = readFileSync(file, "utf8");
    for (const spec of extractImportSpecifiers(src)) {
      if (
        spec.startsWith("node:") ||
        spec === "pg" ||
        spec === "@archwayai/convert-db" ||
        spec === "@archwayai/convert-config" ||
        spec === "@archwayai/convert-host"
      ) {
        violations.push(`${rel}: Shopify extension may not import "${spec}"`);
      }
    }
  }
}

// 6. Zero hardcoded client/tenant brand names inside packages/*, apps/*, extensions/*, or crates/* source/SQL/manifests.
for (const rootDir of ["packages", "apps", "extensions", "crates"]) {
  const base = join(ROOT, rootDir);
  if (!existsSync(base)) continue;
  for (const pkg of readdirSync(base)) {
    const pkgRoot = join(base, pkg);
    if (!statSync(pkgRoot).isDirectory()) continue;
    const dirs = rootDir === "crates" ? ["src", "migrations", "examples"] : ["src", "migrations"];
    for (const sub of dirs) {
      for (const file of walkFiles(join(pkgRoot, sub), [
        ".ts",
        ".tsx",
        ".rs",
        ".sql",
        ".graphql",
      ])) {
        const rel = relative(ROOT, file).split("\\").join("/");
        const src = readFileSync(file, "utf8");
        if (FORBIDDEN_CLIENT_BRAND_RE.test(src)) {
          violations.push(`${rel}: hardcoded client reference detected in OSS source`);
        }
      }
    }
    const manifests =
      rootDir === "crates"
        ? ["Cargo.toml", "package.json"]
        : rootDir === "extensions"
          ? ["shopify.extension.toml", "package.json"]
          : ["package.json"];
    for (const name of manifests) {
      const manifest = join(pkgRoot, name);
      if (!existsSync(manifest)) continue;
      const rel = relative(ROOT, manifest).split("\\").join("/");
      if (FORBIDDEN_CLIENT_BRAND_RE.test(readFileSync(manifest, "utf8"))) {
        violations.push(`${rel}: hardcoded client reference detected in package manifest`);
      }
    }
  }
}

const SKIP_DIRS = new Set(["node_modules", "dist", ".next", "target", ".git"]);

function* walkDocs(dir, markdownOnly) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      yield* walkDocs(full, markdownOnly);
    } else if (!markdownOnly || name.endsWith(".md")) {
      yield full;
    }
  }
}

const docTargets = new Set(["README.md"]);
for (const [dir, markdownOnly] of [
  ["docs", true],
  ["examples", false],
  ["packages", true],
  ["extensions", true],
]) {
  for (const file of walkDocs(join(ROOT, dir), markdownOnly)) {
    docTargets.add(relative(ROOT, file).split("\\").join("/"));
  }
}
for (const rel of docTargets) {
  if (
    FORBIDDEN_CLIENT_BRAND_RE.test(rel) ||
    FORBIDDEN_CLIENT_BRAND_RE.test(rel.replace(/[_./-]+/g, " ")) ||
    FORBIDDEN_CLIENT_BRAND_RE.test(readFileSync(join(ROOT, rel), "utf8"))
  ) {
    violations.push(`${rel}: hardcoded client reference detected in OSS docs/examples`);
  }
}

// 7. agent-pack/ is portable: regular files only, zero client brands, and a current sha256 manifest.
{
  const { files, problems } = scanAgentPack();
  violations.push(...problems);
  for (const file of [...files, "archway.manifest.json"]) {
    const rel = `agent-pack/${file}`;
    const full = join(ROOT, rel);
    if (
      FORBIDDEN_CLIENT_BRAND_RE.test(rel.replace(/[_./-]+/g, " ")) ||
      (existsSync(full) && FORBIDDEN_CLIENT_BRAND_RE.test(readFileSync(full, "utf8")))
    ) {
      violations.push(`${rel}: hardcoded client reference detected in agent pack`);
    }
  }
  if (problems.length === 0) {
    const manifestPath = join(ROOT, "agent-pack/archway.manifest.json");
    const current = existsSync(manifestPath) ? readFileSync(manifestPath, "utf8") : "";
    if (current !== renderManifest(buildAgentPackManifest().manifest)) {
      violations.push(
        "agent-pack/archway.manifest.json: stale or missing; run node scripts/agent-pack-manifest.mjs",
      );
    }
  }
}

// 8. Admin UI subpath mount (CONVERT_ADMIN_BASE_PATH) & Shopify App Bridge client boundaries.
{
  const adminAppDir = join(ADMIN_SRC, "app");
  for (const file of walkFiles(adminAppDir, [".ts", ".tsx"])) {
    const relFromAdminApp = relative(adminAppDir, file).split("\\").join("/");
    if (
      relFromAdminApp === "admin-fetch.ts" ||
      relFromAdminApp.startsWith("api/") ||
      relFromAdminApp.startsWith("auth/")
    ) {
      continue;
    }
    const label = relative(ROOT, file).split("\\").join("/");
    const display = label.startsWith("..") ? file : label;
    const raw = readFileSync(file, "utf8");
    const lines = raw.split("\n");
    const stripped = stripJsComments(raw);

    // 8a. All browser API calls in admin UI must go through adminFetch (adds basePath + App Bridge bearer without cookies).
    for (const m of stripped.matchAll(/(?<![.\w$])fetch\s*\(/g)) {
      const idx = m.index ?? 0;
      const before = stripped.slice(Math.max(0, idx - 24), idx);
      if (/\b(?:function|typeof)\s+$/.test(before)) continue;
      const lineNum = lineNumberAt(raw, idx);
      if (hasBoundaryException(lines, lineNum)) continue;
      violations.push(
        `${display}:${lineNum}: raw fetch() in admin UI bypasses CONVERT_ADMIN_BASE_PATH and Shopify App Bridge credentials:"omit"; use adminFetch() from apps/admin/src/app/admin-fetch.ts`,
      );
    }

    // 8b. Literal root-relative <a href="/..."> in admin UI drops CONVERT_ADMIN_BASE_PATH and ?embedded=1.
    for (const m of stripped.matchAll(
      /<a\b[^>]*\bhref\s*=\s*(?:["']\/(?!\/)|\{\s*["'`]\/(?!\/))/g,
    )) {
      const lineNum = lineNumberAt(raw, m.index ?? 0);
      if (hasBoundaryException(lines, lineNum)) continue;
      violations.push(
        `${display}:${lineNum}: raw <a href="/..."> in admin UI drops CONVERT_ADMIN_BASE_PATH / ?embedded=1; use WorkspaceLink or adminApiPath()`,
      );
    }

    // 8c. Raw form action targeting a root-relative path bypasses CONVERT_ADMIN_BASE_PATH.
    for (const m of stripped.matchAll(
      /(?:\bform\.action\s*=\s*["'`]\/(?!\/)|<form\b[^>]*\baction\s*=\s*(?:["']\/(?!\/)|\{\s*["'`]\/(?!\/)))/g,
    )) {
      const lineNum = lineNumberAt(raw, m.index ?? 0);
      if (hasBoundaryException(lines, lineNum)) continue;
      violations.push(
        `${display}:${lineNum}: raw root-relative form action bypasses CONVERT_ADMIN_BASE_PATH; wrap the path with adminApiPath()`,
      );
    }
  }

  // 8d. apps/admin/src/proxy.ts config.matcher must include "/" so the bare subpath mount root gets CSP and security headers.
  const proxyPath = join(ADMIN_SRC, "proxy.ts");
  if (existsSync(proxyPath)) {
    const proxySrc = stripJsComments(readFileSync(proxyPath, "utf8"));
    const matcherMatch = /\bmatcher\s*:\s*\[([\s\S]*?)\]/.exec(proxySrc);
    if (!matcherMatch || !/["']\/["']/.test(matcherMatch[1])) {
      const label = relative(ROOT, proxyPath).split("\\").join("/");
      const display = label.startsWith("..") ? proxyPath : label;
      violations.push(
        `${display}: config.matcher must include "/" so the bare CONVERT_ADMIN_BASE_PATH mount root receives CSP and security headers`,
      );
    }
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    console.error(`BOUNDARY VIOLATION: ${v}`);
  }
  process.exit(1);
}

console.log("boundaries ok");
