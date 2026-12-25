import { readFileSync } from "node:fs";
import { PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { requireBasePath, requireBuiltBasePath } from "./src/chrome.ts";

const external = ["@archwayai/convert-config", "@archwayai/convert-db", "pg"];
const basePath = requireBasePath(process.env.CONVERT_ADMIN_BASE_PATH);

/** @type {import("next").NextConfig} */
const config = {
  distDir: "dist",
  poweredByHeader: false,
  ...(basePath ? { basePath } : {}),
  env: { NEXT_PUBLIC_CONVERT_BASE_PATH: basePath },
  serverExternalPackages: external,
  // Next 16.4 bundles pnpm workspace links despite serverExternalPackages, under Turbopack and
  // Webpack alike, then fails on convert-db's `new URL("../migrations/", import.meta.url)`.
  // Webpack keeps the verified fallback: Node imports these ESM packages at runtime.
  webpack(config, { isServer }) {
    if (isServer)
      config.externals.push(Object.fromEntries(external.map((p) => [p, `import ${p}`])));
    return config;
  },
};

/** @returns {import("next").NextConfig} */
export default function nextConfig(phase) {
  if (phase === PHASE_PRODUCTION_SERVER) {
    const manifest = new URL("./dist/routes-manifest.json", import.meta.url);
    requireBuiltBasePath(basePath, JSON.parse(readFileSync(manifest, "utf8")).basePath);
  }
  return config;
}
