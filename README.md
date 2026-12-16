# archway-convert

First-party Conversion Rate Optimization (CRO) & Merchandising app for **Archway Commerce** and **Shopify Plus**, built on `@archwayai/host-kit`, `@archwayai/workflow-kit`, `@archwayai/ui`, and `@archwayai/mdx-blocks` / `@archwayai/cms-core`.

## Workspace Packages (Milestone 1 — `C1`)

- **`packages/rules-engine` (`@archwayai/convert-rules-engine`):** Pure, deterministic JSON AST ruleset evaluator (`< 15ms`) supporting cart, line-attribute, customer, locale, UTM, and nested group conditions across static, collection, co-purchase, and variant-upgrade actions, plus HMAC-SHA256 deterministic A/B bucketing with `control_holdout`.
- **`packages/db` (`@archwayai/convert-db`):** PostgreSQL 18 (`uuidv7()`) schema (`convert.*`), idempotent migration runner, and mandatory `FORCE ROW LEVEL SECURITY` tenant-scoped transaction wrapper (`convert_app` `NOSUPERUSER NOBYPASSRLS`).
- **`packages/config` (`@archwayai/convert-config`):** Canonical `convert-profile.json` Zod v4 schema + published JSON Schema (`packages/config/schemas/convert-profile.v1.schema.json`), secret/PII guard, deterministic `export`, dry-run `diff`/`plan`, optimistic-concurrency idempotent `apply` service, and `archway-convert-config` CLI.
- **`examples/magic-story-pilot.convert-profile.json`:** Merchant-generic example profile exercising Thank-You Monetize upsells + holdout A/B experiment, Checkout Softcover-to-Hardcover upgrade, tiered Smart Cart free-shipping/bundle/gift progress bar, Gift Wrap add-on (`_gift_wrap=true`), and Fairing-parity Thank-You attribution survey.

## Workspace Packages (Milestone 2 — `C2`)

- **`packages/host` (`@archwayai/convert-host`):** `ConvertHostPort` over `@archwayai/host-kit` for Shopify and Archway Commerce (order metafields, variant lookup, order re-read, `archway.event.v1` analytics), an in-memory test port (`@archwayai/convert-host/testing`), the idempotent `orders/create` consumer (co-purchase graph, server-truthful `checkout_experiments` attribution, holdout-baselined lift), and `@archwayai/workflow-kit` jobs `rebuild_copurchase_matrix`, `rollup_experiment_lift_daily`, and `export_survey_responses`.
- **`apps/api` (`@archwayai/convert-api`):** Hono API on Node 24. `POST /v1/checkout-blocks/render` and `POST /v1/surveys/submit` require `X-Archway-Timestamp` (unix seconds, within 300 s) and `X-Archway-Signature: v1=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw body bytes>`. Only an explicit `requireTimestamp: false` accepts an untimestamped signature over the bare body. With per-tenant keys (`resolveProviderSecret`), `X-Archway-Tenant-Id` selects the key, and a body naming another tenant gets 403. Responses carry `X-Archway-Timestamp` and a signature over `<timestamp>.<body>` with the same key. Render fails open with no blocks after at most 800 ms, and no database transaction stays open during host calls. `GET /v1/config/export`, `POST /v1/config/plan`, and `PUT /v1/config/apply` take `Authorization: Bearer <token>`. `resolveAdminSession` maps the token to a principal that fixes the audit actor and the tenants it may touch. `GET /health` and `GET /ready` report liveness and Postgres readiness.
- **`packages/db/migrations/0002_c2_webhook_receipts.sql`:** additive `convert.order_receipts` (append-only for `convert_app`), `convert.copurchase_product_counts`, and `convert.copurchase_variant_counts` (the lift denominator for target variants), all `ENABLE` + `FORCE ROW LEVEL SECURITY`. It also adds `survey_responses.metafield_status` / `approval_request_id`, `experiment_exposures.surface`, and a partial index for unconverted cart exposures.

## Verification & Local Development

Requires **Node >= 24.11.0**, **pnpm 10.x**, and **PostgreSQL 18** (local `postgresql@18` binaries, Docker `postgres:18-alpine`, or `TEST_DATABASE_URL`).

```sh
pnpm install --ignore-scripts
pnpm verify
```

Individual checks:

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm boundaries:check
pnpm schema:check
pnpm test
```

## Architecture & Decisions

- Milestone 1 Design & Runtime Notes: `docs/architecture-c1.md`
- Keystone Decision: `Wiki/Decisions/2026-12-16-estate-reviews-cro-and-archway-convert.md`
- Config-as-Code Standard: `Wiki/Decisions/2026-12-16-estate-config-as-code-and-headless-control.md`
- Estate Runtime Standard: `Wiki/Decisions/2026-12-14-archway-estate-rust-and-typescript.md`
- Licensed under Apache-2.0 (`LICENSE`).
