# Archway Convert Database Architecture (PostgreSQL 18)

Archway Convert runs on **PostgreSQL 18+** (using native `uuidv7()`) with checksum-verified forward-only SQL migrations in `packages/db/migrations/` (`0001`..`0023+`), least-privilege database roles, and `ENABLE + FORCE ROW LEVEL SECURITY` on all 30 application tables (`27` in schema `convert` + `3` workflow tables in schema `public`).

## Tenant Scope Helper (`public.archway_tenant_id()`)

Migration `0023_rls_tenant_helper_and_comments.sql` defines `public.archway_tenant_id() RETURNS uuid` (`LANGUAGE plpgsql STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog`), updates `convert.current_tenant_id()` to delegate to it (retaining `SET search_path = pg_catalog, pg_temp`), and rewrites all 30 tenant-isolation RLS policies in-place to `(SELECT public.archway_tenant_id())` so PostgreSQL 18 evaluates the tenant scope as an `InitPlan` with zero duplicate permissive policies.

### Strict Dual-GUC Truth Table

During the rolling-upgrade transition from legacy `app.current_tenant_id` to canonical `app.workspace_id`, `public.archway_tenant_id()` enforces a fail-closed, conflict-rejecting truth table (no silent `COALESCE` preference):

| `app.workspace_id`      | `app.current_tenant_id`   | Result                                                                              |
| ----------------------- | ------------------------- | ----------------------------------------------------------------------------------- |
| Missing / empty         | Missing / empty           | `NULL` (fail-closed: `SELECT` sees 0 rows, `INSERT`/`UPDATE` rejected with `42501`) |
| Valid UUID `A`          | Missing / empty           | Returns `A`                                                                         |
| Missing / empty         | Valid UUID `A`            | Returns `A` (rolling-upgrade compatibility)                                         |
| Valid UUID `A`          | Valid UUID `A`            | Returns `A`                                                                         |
| Valid UUID `A`          | Valid UUID `B` (`A <> B`) | Raises `22023` (`conflicting tenant scope GUCs`)                                    |
| Malformed non-empty     | Missing / empty / valid   | Raises `22P02` (`invalid_text_representation`)                                      |
| Missing / empty / valid | Malformed non-empty       | Raises `22P02` (`invalid_text_representation`)                                      |

### Runtime Dual-Write Scoping

`packages/db/src/rls.ts` (`withTenantTransaction` and `readTenantRevision`) sets both `app.current_tenant_id` and `app.workspace_id` identically in the same single-round-trip Simple Query preamble (`is_local = true`) inside explicit transactions, keeping transaction-pooling safety intact across PgBouncer and Neon.

## Least-Privilege Role Model

- **`convert_app`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): ordinary tenant-scoped runtime role bound by `FORCE ROW LEVEL SECURITY` on all 30 tables; `TEMP` privilege is revoked from `PUBLIC` and `convert_app`.
- **`convert_workflow_worker`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): queue poller role explicitly granted cross-workspace queue access on `public.workflow_runs`, `public.workflow_steps`, and `public.workflow_signals` via the dedicated `workflow_worker_queue` policy.
- **`convert_shop_lookup`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): narrow pre-authentication role permitted solely to invoke `convert.resolve_active_shopify_tenant(text)`.

## Identity Preservation (Astra Wave 3A / 3B)

Migrations `0001..0022` are frozen and checksum-enforced by `packages/db/src/migrate.ts` (which rejects both modified checksums and missing migration files).

`tenant_id uuid` columns remain physically unchanged across Convert tables to preserve:

- Shopify order receipt deduplication (`convert.order_receipts` `UNIQUE` / `ON CONFLICT (tenant_id, order_id)` in `packages/host/src/orders-consumer.ts`).
- Deterministic Rust `convert-kernel` experiment assignment bucketing (`crates/convert-kernel/src/experiments.rs`).
- Existing `public.workflow_runs.workspace_id text` contract from `0015_security_wave_s4.sql`.

## Schema Snapshot and Live PG18 Contract Gate

- **Canonical schema snapshot**: `packages/db/migrations/schema.sql` is a deterministic PostgreSQL 18 `pg_dump --schema-only --no-owner --no-privileges --exclude-table=public.convert_schema_migrations` output stripped of volatile PG18 headers (`--` comments, `\restrict`/`\unrestrict`, session timeout `SET` lines, `pg_attver`). `packages/db/src/migrate.ts` ignores `schema.sql`.
- **Live PG18 contract gate**: `packages/db/test/pg-contract-gate.test.ts` verifies under `convert_app` (`NOSUPERUSER NOBYPASSRLS`) on live PostgreSQL 18:
  - Two-tenant isolation via dual-write, canonical-only (`app.workspace_id`), and legacy-only (`app.current_tenant_id`) scopes.
  - Fail-closed behavior when both GUCs are unset (`0` rows / `42501`).
  - Conflict rejection (`22023`) when `app.workspace_id <> app.current_tenant_id`.
  - Malformed UUID rejection (`22P02`) on either GUC without short-circuiting.
  - Single-backend physical connection reuse (`max: 1`) across commits, rollbacks, and `ROLLBACK TO SAVEPOINT`.
  - Complete `COMMENT ON TABLE` coverage across all 30 Convert tables, preserved `workflow_worker_queue` policies, and zero drift against `packages/db/migrations/schema.sql`.
