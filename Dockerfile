# syntax=docker/dockerfile:1.20
FROM node:24-slim AS workspace
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents apps/api/package.json packages/*/package.json ./

FROM workspace AS build
RUN pnpm --filter @archwayai/convert-api... install --frozen-lockfile --ignore-scripts
COPY tsconfig.base.json ./
COPY --parents apps/api/tsconfig*.json apps/api/src packages/*/tsconfig*.json packages/*/src ./
RUN pnpm --filter @archwayai/convert-api... build

FROM workspace AS dependencies
RUN pnpm --filter @archwayai/convert-api... install --prod --frozen-lockfile --ignore-scripts

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4420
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
