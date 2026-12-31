# Contributing to Archway Convert

Contributions are welcome under the [Apache License 2.0](LICENSE).

## Prerequisites

- Node.js `>= 24.11.0` (see `.node-version`)
- pnpm `10.x` (pinned in `package.json`)
- PostgreSQL 18 (required for database, API, host, config-pg18, and MCP integration tests; not needed for `pnpm test:unit` or `pnpm verify:static`)
- Rust `1.100.1` via `rust-toolchain.toml` (only if you modify `crates/convert-kernel` or rebuild Shopify Function WASM binaries; JS/TS contributors use the committed WASM artifact in `packages/rules-engine/wasm/`)

## Development workflow

1. Install dependencies with scripts disabled:

```sh
pnpm install --frozen-lockfile --ignore-scripts
```

2. Run the static gate and pure unit suite (no PostgreSQL required):

```sh
pnpm verify:static
pnpm test:unit
```

3. Run full PostgreSQL 18 integration tests against a disposable PostgreSQL 18 instance when touching `packages/db`, `packages/host`, `packages/config`, `packages/mcp`, or `apps/api`:

```sh
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test
```

4. If you modify `crates/convert-kernel`, verify Rust formatting, clippy, tests, and reproducible WASM output:

```sh
cargo fmt --all --check
cargo test --workspace --locked
crates/convert-kernel/build-wasm.sh --check
```

## Architecture rules

- Keep package boundaries intact (`pnpm boundaries:check`). `packages/rules-engine` stays pure, `packages/db` imports only `pg` and `node:*`, and `packages/sdk` plus Shopify extensions stay browser-pure.
- Never edit applied migrations (`0001` through `0028`). Add new forward-only migrations with `SET LOCAL lock_timeout` and `ENABLE + FORCE ROW LEVEL SECURITY`, and keep `packages/db/migrations/schema.sql` in sync (`pnpm db:contracts:check`).
- Keep `packages/config/schemas/*.json` synced with TypeScript schemas (`pnpm schema:check`) and `agent-pack/archway.manifest.json` synced when editing `agent-pack/`.
- Run database migrations and checks through `@archwayai/convert-db` (`pnpm db:migrate` and `pnpm db:verify`).
- Update `DESIGN.md` in the same pull request when changing admin UI screens.

## Pull requests

- Keep pull requests focused on one change.
- Explain why the change is needed and list the exact verification commands you ran.
- Never commit `.env` files, credentials, real customer data, or private client identifiers.
