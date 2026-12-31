# syntax=docker/dockerfile:1.20
# node:24-slim pinned to its multi-arch OCI index digest (Docker Hub, 2026-12-20). Bump tag and digest together.
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS workspace
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents apps/admin/package.json packages/*/package.json ./

FROM workspace AS build
ARG CONVERT_ADMIN_BASE_PATH=""
ENV NEXT_TELEMETRY_DISABLED=1 CONVERT_ADMIN_BASE_PATH=${CONVERT_ADMIN_BASE_PATH}
RUN --mount=type=cache,id=pnpm-convert,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store --filter @archwayai/convert-admin... install --frozen-lockfile --ignore-scripts
COPY tsconfig.base.json ./
COPY --parents apps/admin/tsconfig*.json apps/admin/next.config.mjs apps/admin/postcss.config.mjs apps/admin/src packages/*/tsconfig*.json packages/*/src packages/sdk/minify-react.mjs packages/rules-engine/wasm ./
RUN pnpm --filter @archwayai/convert-admin... build

FROM workspace AS dependencies
RUN --mount=type=cache,id=pnpm-convert,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store --filter @archwayai/convert-admin... install --prod --frozen-lockfile --ignore-scripts

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
WORKDIR /app
ARG CONVERT_ADMIN_BASE_PATH=""
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3197 NEXT_TELEMETRY_DISABLED=1 CONVERT_ADMIN_BASE_PATH=${CONVERT_ADMIN_BASE_PATH} NODE_OPTIONS="--disable-proto=throw"
COPY --from=dependencies /app/ ./
COPY --from=build --chown=node:node --parents /app/./apps/admin/dist /app/./packages/*/dist ./
COPY --parents apps/admin/next.config.mjs apps/admin/src/base-path.ts apps/admin/src/runtime-preflight.ts apps/admin/src/chrome.ts packages/db/migrations packages/rules-engine/wasm ./
USER node
WORKDIR /app/apps/admin
EXPOSE 3197
# node:24-slim has no curl; probe <basePath>/api/health with the built-in fetch.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3197)+(process.env.CONVERT_ADMIN_BASE_PATH||'')+'/api/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["sh", "-c", "exec node node_modules/next/dist/bin/next start -H \"${HOSTNAME:-0.0.0.0}\" -p \"${PORT:-3197}\""]
