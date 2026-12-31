import { fileURLToPath } from "node:url";
import { PHASE_PRODUCTION_SERVER } from "next/constants.js";
import { requireBasePath } from "./src/base-path.ts";
import { verifyAdminDist } from "./src/runtime-preflight.ts";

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
    verifyAdminDist({
      distDir: fileURLToPath(new URL("./dist", import.meta.url)),
      configuredBasePath: basePath,
      checkWritableCache: process.env.CONVERT_ADMIN_READONLY_DIST !== "1",
    });
  }
  return config;
}
