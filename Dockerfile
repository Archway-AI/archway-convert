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
EXPOSE 4420
# Worker command override: node apps/api/dist/runtime/worker.js
CMD ["node", "apps/api/dist/runtime/serve.js"]
