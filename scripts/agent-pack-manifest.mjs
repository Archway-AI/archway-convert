// Writes agent-pack/archway.manifest.json from the files on disk, or with --check verifies it is current.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const AGENT_PACK_DIR = join(ROOT, "agent-pack");
export const MANIFEST_NAME = "archway.manifest.json";

const MEDIA_TYPES = { ".md": "text/markdown", ".json": "application/json" };

/** Every entry under agent-pack/, as repo-relative-to-pack posix paths; symlinks and special files are reported. */
export function scanAgentPack(dir = AGENT_PACK_DIR) {
  const files = [];
  const problems = [];
  const walk = (current) => {
    for (const name of readdirSync(current).toSorted()) {
      const full = join(current, name);
      const rel = relative(dir, full).split("\\").join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) problems.push(`${rel}: symlinks are not allowed in agent-pack/`);
      else if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) files.push(rel);
      else problems.push(`${rel}: only regular files are allowed in agent-pack/`);
    }
  };
  if (existsSync(dir)) walk(dir);
  return { files: files.filter((f) => f !== MANIFEST_NAME), problems };
}

export function buildAgentPackManifest(dir = AGENT_PACK_DIR) {
  const { files, problems } = scanAgentPack(dir);
  const manifest = {
    schema: "archway.agent-pack.v1",
    name: "archway-convert",
    description:
      "Portable agent pack for Archway Convert: operating rules, MCP wiring, permissions, skills, references and example config.",
    license: "Apache-2.0",
    entrypoints: {
      instructions: "AGENTS.md",
      mcp: "mcp.json",
      permissions: "permissions.json",
    },
    files: files.map((path) => {
      const bytes = readFileSync(join(dir, path));
      return {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.length,
        mediaType: MEDIA_TYPES[extname(path)] ?? "application/octet-stream",
      };
    }),
  };
  return { manifest, problems };
}

export const renderManifest = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const { manifest, problems } = buildAgentPackManifest();
  const target = join(AGENT_PACK_DIR, MANIFEST_NAME);
  const expected = renderManifest(manifest);
  if (problems.length === 0 && check) {
    const actual = existsSync(target) ? readFileSync(target, "utf8") : "";
    if (actual !== expected) {
      problems.push(`${MANIFEST_NAME} is stale; run node scripts/agent-pack-manifest.mjs`);
    }
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`AGENT PACK: ${problem}`);
    process.exit(1);
  }
  if (!check) writeFileSync(target, expected);
  console.log(`agent-pack manifest ${check ? "ok" : "written"} (${manifest.files.length} files)`);
}
