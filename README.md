# archway-convert

Conversion-rate optimization and merchandising for Shopify Plus and Archway Commerce: rules-driven upsells, checkout blocks, post-purchase offers, and experiments with holdout lift.

## Workspace

- `packages/rules-engine`: deterministic ruleset evaluator and A/B bucketing
- `packages/db`: PostgreSQL 18 schema, migrations, and RLS tenant transactions
- `packages/config`: `convert-profile.json` schema, diff/plan/apply, and CLI
- `packages/host`: host port, orders consumer, and workflow jobs
- `packages/functions-bridge`: Shopify Functions reconciler
- `packages/landing-pages`, `packages/post-purchase`, `packages/mcp`, `packages/sdk`
- `apps/api`: Hono API; `apps/admin`: admin console
- `crates/convert-kernel`: Rust kernel
- `extensions/*`: Shopify checkout, cart, discount, and post-purchase extensions
- `examples/merchant-pilot.convert-profile.json`: example profile

## Development

Requires Node >= 24.11.0, pnpm 10.x, and PostgreSQL 18 (or `TEST_DATABASE_URL`).

```sh
pnpm install --ignore-scripts
pnpm verify
```

See `docs/deployment.md` and `docs/shopify-plus-deploy.md`.

Licensed under Apache-2.0 (`LICENSE`).

## Design

[DESIGN.md](DESIGN.md) says how Convert uses the shared Archway frame, sign-in and design rules. Read it before you change a screen.
