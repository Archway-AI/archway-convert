# archway-convert

First-party Conversion Rate Optimization (CRO) & Merchandising app for **Archway Commerce** and **Shopify Plus**, built on `@archwayai/host-kit`, `@archwayai/workflow-kit`, `@archwayai/ui`, and `@archwayai/mdx-blocks` / `@archwayai/cms-core`.

## Workspace Packages (Milestone 1 — `C1`)

- **`packages/rules-engine` (`@archwayai/convert-rules-engine`):** Pure, deterministic JSON AST ruleset evaluator (`< 15ms`) supporting cart, line-attribute, customer, locale, UTM, and nested group conditions across static, collection, co-purchase, and variant-upgrade actions, plus HMAC-SHA256 deterministic A/B bucketing with `control_holdout`.
- **`packages/db` (`@archwayai/convert-db`):** PostgreSQL 18 (`uuidv7()`) schema (`convert.*`), idempotent migration runner, and mandatory `FORCE ROW LEVEL SECURITY` tenant-scoped transaction wrapper (`convert_app` `NOSUPERUSER NOBYPASSRLS`).
- **`packages/config` (`@archwayai/convert-config`):** Canonical `convert-profile.json` Zod v4 schema + published JSON Schema (`packages/config/schemas/convert-profile.v1.schema.json`), secret/PII guard, deterministic `export`, dry-run `diff`/`plan`, optimistic-concurrency idempotent `apply` service, and `archway-convert-config` CLI.
- **`examples/magic-story-pilot.convert-profile.json`:** Merchant-generic example profile exercising Thank-You Monetize upsells + holdout A/B experiment, Checkout Softcover-to-Hardcover upgrade, tiered Smart Cart free-shipping/bundle/gift progress bar, Gift Wrap add-on (`_gift_wrap=true`), and Fairing-parity Thank-You attribution survey.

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
