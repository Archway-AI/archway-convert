# Archway Convert

[![CI](https://github.com/Archway-AI/archway-convert/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-convert/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Shopify Functions WASM <256 KiB](https://img.shields.io/badge/Shopify_Functions_WASM-%3C256_KiB-orange.svg)](docs/shopify-plus-deploy.md)
[![PostgreSQL 18+](https://img.shields.io/badge/PostgreSQL-18%2B-336791.svg)](docs/database.md)

Self-hosted conversion-rate optimization, merchandising, and holdout-lift experimentation for Shopify Plus and Archway Commerce. Licensed under Apache-2.0.

![Archway Convert Admin Console overview with active holdout-lift experiments, 95% confidence intervals, and traffic-split checks](docs/assets/convert-admin.png)

_Archway Convert Admin Console in interactive preview mode. The overview reports checkout completion lift, 95% confidence intervals, and traffic-split checks across Checkout, Smart Cart, and Landing page experiments._

## Why Archway Convert

VWO, Rebuy, and AfterSell run closed black-box rulesets, bill percentages of attributed GMV, and inject opaque client scripts into carts and checkouts. Archway Convert gives you a deterministic Rust/WASM engine, PostgreSQL 18 multi-tenant isolation, and Git-governed merchandising profiles you own end to end.

- **Deterministic Rust/WASM rules kernel.** `crates/convert-kernel` compiles to byte-reproducible WebAssembly for the API, browser SDK (core `convert_kernel.wasm` stays under its `800 KiB` budget; see [performance budgets](docs/performance-budgets.md)), and Shopify Functions (`shopify-discounts` and `shopify-cart-transform` binaries stay strictly under `256 KiB`).
- **Holdout-lift experiments.** Sticky HMAC-SHA256 bucketing pairs treatment offers with explicit `control_holdout` variants and zero-PII exposure tracking to measure true incremental revenue.
- **Native Shopify Functions and checkout extensions.** Ships declarative Shopify Checkout UI, Post-Purchase, Discounts, and Cart Transform extensions aligned to Shopify API `2026-10`.
- **Forced PostgreSQL 18 RLS.** All 30 tables enforce `ENABLE + FORCE ROW LEVEL SECURITY` via transaction-local `app.workspace_id` under least-privilege roles (`convert_app`, `convert_workflow_worker`, `convert_shop_lookup`).
- **Governed Config-as-Code and MCP.** Manage rulesets, blocks, experiments, surveys, and landing pages (`examples/merchant-pilot.convert-profile.json`, `archway.convert.config.v1`) with dry-run `plan`, `diff`, and `apply` over HTTP, CLI, or MCP.

## Architecture

```mermaid
flowchart LR
  Storefront["Storefront and Checkout (SDK + Shopify Extensions)"] -->|Signed offers, promos, surveys| API["Convert API (Hono + Node 24, :4420)"]
  Admin["Convert Admin (Next.js 16, :3197)"] -->|Config-as-Code and analytics| API
  API -->|Deterministic rules and bucketing| Kernel["convert-kernel (Rust/WASM)"]
  API -->|app.workspace_id + FORCE RLS| PG["PostgreSQL 18 (convert_app role)"]
  Worker["Background Worker (Workflows, Rollups, Retention)"] -->|convert_workflow_worker| PG
  Hosts["Shopify Plus and Archway Commerce"] -->|Webhooks and Functions sync| API
```

## 60-second quickstart

Requires Docker with Compose v2 (or Node 24.11+, pnpm 10.x, and PostgreSQL 18 for native runs).

1. Clone the repository.

```sh
git clone https://github.com/Archway-AI/archway-convert.git
cd archway-convert
```

2. Generate a local `.env` with strong random secrets (`umask 077`, mode `0600`).

```sh
./scripts/quickstart.sh
```

3. Start PostgreSQL 18 (`:5443`), migrations, least-privilege roles (`convert_api`, `convert_worker`), API (`:4420`), worker, and Admin (`:3197`).

```sh
docker compose up -d --build --wait
```

4. Run the one-command live local demo against the running API (`:4420`) and PostgreSQL 18 (`:5443`). It provisions or reuses a local demo tenant (`demo-local`), verifies config export, runs a real Rust/WASM ruleset evaluation via `POST /v1/debug/trace-offer`, and prints the live decision plus copy-paste `curl` commands using your local `.env` token.

```sh
./scripts/demo-live.sh
```

You can also probe individual endpoints with `curl`:

```sh
# Liveness and PostgreSQL 18 readiness
curl -fsS http://127.0.0.1:4420/health
curl -fsS http://127.0.0.1:4420/ready

# Public Config-as-Code JSON Schema (archway.convert.config.v1)
curl -fsS http://127.0.0.1:4420/v1/config/schema.json | head -c 200

# Trace an inline ruleset evaluation against the tenant UUID printed by ./scripts/demo-live.sh
printf 'Paste the tenant ID printed by demo-live.sh and press Enter\n'
IFS= read -r TENANT_ID </dev/tty
export TENANT_ID
set -a && . ./.env && set +a
curl -fsS -X POST http://127.0.0.1:4420/v1/debug/trace-offer \
  -H "authorization: Bearer ${CONVERT_ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d '{
    "tenantId": "'"${TENANT_ID}"'",
    "ruleset": {
      "id": "rs_smoke",
      "name": "Gift wrap smoke",
      "version": 1,
      "enabled": true,
      "maxResults": 1,
      "rules": [{
        "id": "r_gt_25",
        "priority": 10,
        "match": "all",
        "conditions": [{ "type": "cart_subtotal", "minCents": 2500 }],
        "action": { "type": "static_variants", "variantIds": ["gid://shopify/ProductVariant/1000000001"] }
      }]
    },
    "context": {
      "countryCode": "US",
      "cart": {
        "currencyCode": "USD",
        "subtotalCents": 4900,
        "lines": [{ "lineId": "l1", "productId": "gid://shopify/Product/2001", "variantId": "gid://shopify/ProductVariant/1000000002", "quantity": 1, "unitPriceCents": 4900 }]
      }
    }
  }'
```

Open Admin Console at `http://localhost:3197`.

### Interactive preview mode and connected local API

Docker Compose starts Convert Admin in interactive preview mode by default (`CONVERT_API_URL` unset and `CONSOLE_OIDC_ENABLED` off). In preview mode, Admin renders sample rulesets, experiments, and reports in memory without mutating PostgreSQL, while Convert API at `http://127.0.0.1:4420` runs live against PostgreSQL 18 (`:5443`).

Run `./scripts/demo-live.sh` to exercise a real live Convert API and PostgreSQL 18 tenant in one command using the local `CONVERT_ADMIN_TOKEN` generated by `./scripts/quickstart.sh`, with zero external OIDC or Shopify credentials.

To connect Admin to your local API against the tenant UUID printed by `./scripts/demo-live.sh`, start Admin natively with a loopback or HTTPS `CONVERT_API_URL` and either Console OIDC (`CONSOLE_OIDC_ENABLED=true`, `CONSOLE_OIDC_ISSUER`, `CONSOLE_OIDC_AUDIENCE`, `CONSOLE_OIDC_CLIENT_ID`, `CONSOLE_OIDC_STORE_BINDINGS_JSON`), Shopify Admin session auth, or gateway mode with a target tenant UUID:

```sh
printf 'Paste the tenant ID printed by demo-live.sh and press Enter\n'
IFS= read -r TENANT_ID </dev/tty
export TENANT_ID
CONVERT_API_URL=http://127.0.0.1:4420 \
CONVERT_TENANT_ID="${TENANT_ID}" \
CONSOLE_OIDC_ENABLED=false \
CONVERT_ADMIN_ORIGIN=http://localhost:3197 \
pnpm start:admin
```

In gateway mode, callers send `Authorization: Bearer <CONVERT_ADMIN_TOKEN>` (generated in `.env` by `./scripts/quickstart.sh`). See [deployment guide](docs/deployment.md) for production Console OIDC and Shopify Admin wiring.

### Run natively with Node 24

After `./scripts/quickstart.sh` and starting PostgreSQL 18 (`docker compose up -d postgres`):

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
set -a && . ./.env && set +a
DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm db:migrate
DATABASE_URL="$MIGRATION_DATABASE_URL" pnpm db:verify
docker compose run --rm db-roles
pnpm start
```

`pnpm start` and `pnpm dev` load `.env` automatically with `--env-file-if-exists=.env`. Run the background worker in a second shell with `DATABASE_URL="$WORKER_DATABASE_URL" pnpm start:worker`.

## Rust and WebAssembly toolchain

TypeScript and JavaScript contributors do not need Rust installed. The byte-reproducible WASM binary and its manifest are committed under `packages/rules-engine/wasm/convert_kernel.wasm` and verified in CI.

Install Rust only when editing `crates/convert-kernel` or building Shopify Functions locally. The repository pins the Rust toolchain in [`rust-toolchain.toml`](rust-toolchain.toml) (`1.100.1` with `rustfmt`, `clippy`, and `wasm32-unknown-unknown`; add `wasm32-wasip1` for Shopify Function builds).

## Workspace layout

- `crates/convert-kernel`: Rust ruleset evaluator and Shopify Function WASM crate
- `packages/rules-engine`: deterministic ruleset evaluator, prebuilt WASM loader, and HMAC A/B bucketing
- `packages/db`: PostgreSQL 18 schema (`0001`..`0028`), single-source migration CLI, and RLS transactions
- `packages/config`: `convert-profile.json` and `archway.convert.config.v1` schema, overlays, diff/plan/apply, and CLI
- `packages/host`: host port, orders/co-purchase consumer, and durable workflow jobs
- `packages/functions-bridge`: Shopify Functions reconciler
- `packages/landing-pages`, `packages/post-purchase`, `packages/mcp`, `packages/sdk`: storefront SDK and surface packages
- `apps/api`: Hono HTTP API and background worker
- `apps/admin`: Next.js 16 merchant admin console
- `extensions/`: Shopify Checkout UI, Post-Purchase, Discounts, and Cart Transform extensions
- `examples/merchant-pilot.convert-profile.json`: example merchant profile

## Verification and testing

Run unit tests and static checks without PostgreSQL 18:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm verify:static
pnpm test:unit
```

Run the full suite (including PostgreSQL 18 RLS, migration, host, and API integration tests) against a disposable PostgreSQL 18 instance:

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm verify
```

## Documentation and design

- [Database architecture and PG18 RLS](docs/database.md)
- [Deployment and runtime operations](docs/deployment.md)
- [Shopify Plus deployment checklist](docs/shopify-plus-deploy.md)
- [Performance budgets](docs/performance-budgets.md)
- [Admin design rules](DESIGN.md)
- [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md)

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for attribution details.
