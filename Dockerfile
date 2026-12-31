# syntax=docker/dockerfile:1.20
# node:24-slim pinned to its multi-arch OCI index digest (Docker Hub, 2026-12-20). Bump tag and digest together.
FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS workspace
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents apps/api/package.json packages/*/package.json ./

FROM workspace AS build
RUN --mount=type=cache,id=pnpm-convert,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store --filter @archwayai/convert-api... install --frozen-lockfile --ignore-scripts
COPY tsconfig.base.json ./
COPY --parents apps/api/tsconfig*.json apps/api/src packages/*/tsconfig*.json packages/*/src ./
RUN pnpm --filter @archwayai/convert-api... build

FROM workspace AS dependencies
RUN --mount=type=cache,id=pnpm-convert,target=/pnpm/store \
  pnpm --store-dir=/pnpm/store --filter @archwayai/convert-api... install --prod --frozen-lockfile --ignore-scripts

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4420 NODE_OPTIONS="--disable-proto=throw"
COPY --from=dependencies /app/ ./
COPY --from=build --parents /app/./apps/api/dist /app/./packages/*/dist ./
COPY --parents packages/db/migrations packages/rules-engine/wasm ./
USER node

# Background worker: no HTTP listener, so no HTTP health probe (the base image inherits none).
FROM runtime AS worker
HEALTHCHECK NONE
CMD ["node", "apps/api/dist/runtime/worker.js"]

# API (default, final stage): `docker build .` produces this image.
FROM runtime AS api
EXPOSE 4420
# node:24-slim has no curl; probe /health with the built-in fetch.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4420)+'/health',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/api/dist/runtime/serve.js"]
