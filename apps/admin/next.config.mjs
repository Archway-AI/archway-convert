const external = ["@archwayai/convert-config", "@archwayai/convert-db", "pg"];

/** @type {import("next").NextConfig} */
export default {
  distDir: "dist",
  poweredByHeader: false,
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
