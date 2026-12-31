# Archway Convert database architecture (PostgreSQL 18)

Archway Convert runs on PostgreSQL 18+ (using native `uuidv7()`) with checksum-verified forward-only SQL migrations in `packages/db/migrations/` (`0001` through `0028`), least-privilege database roles, and `ENABLE + FORCE ROW LEVEL SECURITY` on all 30 application tables (`27` in schema `convert` and `3` workflow tables in schema `public`).

## Tenant scope helper (`public.archway_tenant_id()`)

Migration `0028_retire_legacy_guc_reader.sql` is live on `main`. `public.archway_tenant_id()` reads only `app.workspace_id`, and `convert.current_tenant_id()` delegates to it. The retired `app.current_tenant_id` setting is ignored, including when it contains a different UUID or a malformed value.

| `app.workspace_id`        | Result                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| Missing or empty          | Returns `NULL`. Scoped reads, updates, and deletes see zero rows. Inserts fail with `42501`. |
| Valid UUID                | Returns that UUID and scopes access to its workspace.                                        |
| Malformed non-empty value | Raises `22P02`.                                                                              |

Both helpers are `LANGUAGE sql STABLE SECURITY INVOKER PARALLEL RESTRICTED` with `search_path = pg_catalog, pg_temp`. All 30 tenant policies call `(SELECT public.archway_tenant_id())`, which PostgreSQL evaluates as an InitPlan. The workflow worker and shop lookup keep their role-specific access.

### Runtime scoping

`withTenantTransaction` and `readTenantRevision` in `packages/db/src/rls.ts` set `app.workspace_id` inside explicit transactions. The standard role-switch path sends the transaction-local setting in a single-round-trip preamble. Before reverting any writer to a legacy build that reads `app.current_tenant_id`, deploy a forward migration that restores the dual reader on every affected database.

## Least-privilege role model

- **`convert_app`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): ordinary tenant-scoped runtime role bound by `FORCE ROW LEVEL SECURITY` on all 30 tables. `TEMP` privilege is revoked from `PUBLIC` and `convert_app`.
- **`convert_workflow_worker`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): queue poller role explicitly granted cross-workspace queue access on `public.workflow_runs`, `public.workflow_steps`, and `public.workflow_signals` via the dedicated `workflow_worker_queue` policy.
- **`convert_shop_lookup`** (`NOLOGIN NOSUPERUSER NOBYPASSRLS`): pre-authentication role with access to the public scope helper. It can look up tenant data only through `convert.resolve_active_shopify_tenant(text)`.

## Workspace identity and migration history

Migrations `0001` through `0028` are frozen and applied in order. The runner checks each recorded checksum, rejects missing files, and commits each migration file in its own transaction.

All 27 tables in schema `convert` use `workspace_id` for the workspace UUID, preserving receipt deduplication, notified workspace IDs, and the exact `tenantId` bytes used by `convert-kernel` for experiment assignment and exposure hashing. The three `public.workflow_*` tables keep their text workspace identity and queue policies.

- `0024_expand_workspace_id.sql` added and backfilled `workspace_id` across all 27 Convert tables.
- `0026_cutover_workspace_id.sql` cut RLS policies, routines, and application SQL over to `workspace_id` while preserving the exposure row lock order from `0025_redaction_exposure_lock_order.sql`.
- `0027_contract_drop_tenant_id.sql` promoted `workspace_id` to the primary and foreign keys and dropped the legacy `tenant_id` columns, indexes, and synchronization triggers.
- `0028_retire_legacy_guc_reader.sql` retired the legacy `app.current_tenant_id` GUC fallback in `public.archway_tenant_id()`.

### Concurrency insert guards

On `tenants`, `experiment_exposures`, `survey_impressions`, `survey_responses`, and `hosted_survey_submissions`, `zz_guard_workspace_insert` protects simultaneous first inserts before conflict arbitration.

- The exposure guard takes one transaction advisory lock per workspace and experiment in `COLLATE "C"` order. Simultaneous first inserts for the same subject serialize cleanly while unrelated experiments proceed independently.
- The survey impression guard first tries `FOR KEY SHARE NOWAIT` on the existing key and returns early if it locks the row. An absent or busy key takes a transaction advisory lock by workspace, survey key, and order ID in survey-then-order order under checkout's 20 ms lock timeout.
- The remaining three guards take a transaction advisory lock by table and workspace. The separate co-purchase transaction lock still protects receipt ingestion against concurrent redaction and replay.

## Upgrading existing deployments

Fresh installations apply `0001` through `0028` in one `DATABASE_URL=... pnpm db:migrate` pass with no manual steps.

When upgrading an older populated database that predates `0027`:

1. Ensure all running API and worker replicas use the current workspace-scoped SQL (`workspace_id` and `app.workspace_id`) and disable runtime migrations (`CONVERT_RUN_MIGRATIONS=false`).
2. Take and verify a restorable backup (database, roles, grants, and migration ledger).
3. In a separate session outside an explicit transaction, prebuild the root primary-key index concurrently:
   `CREATE UNIQUE INDEX CONCURRENTLY tenants_workspace_id_pkey_idx ON convert.tenants (workspace_id);`
   Clear any invalid index if the build fails before retrying.
4. Pause or buffer write traffic, drain active and idle-in-transaction sessions, and run `DATABASE_URL=... pnpm db:migrate` with a session-pinned migration role that owns the tables and can bypass `FORCE ROW LEVEL SECURITY`.
5. Run `DATABASE_URL=... pnpm db:verify` to verify PostgreSQL 18 version, checksums, `public.archway_tenant_id()`, and `ENABLE + FORCE ROW LEVEL SECURITY` before reopening traffic.

Keep the database forward-only. If an upgrade fails before commit (`55P03` lock contention or timeout), clear the blocker and re-run `pnpm db:migrate`. After commit, prefer a forward fix or restore the pre-upgrade backup into a separate database rather than editing the migration ledger.

## Schema snapshot and live PG18 contract gates

- **Canonical schema snapshot.** `packages/db/migrations/schema.sql` is a deterministic PostgreSQL 18 `pg_dump --schema-only --no-owner --no-privileges --exclude-table=public.convert_schema_migrations` output stripped of volatile PG18 headers (`--` comments, `\restrict`/`\unrestrict`, session timeout `SET` lines, `pg_attver`). `packages/db/src/migrate.ts` ignores `schema.sql`.
- **Live PG18 contract gate.** `packages/db/test/pg-contract-gate.test.ts` verifies under `convert_app` (`NOSUPERUSER NOBYPASSRLS`) on live PostgreSQL 18:
  - Read isolation across 27 UUID tables and 3 workflow tables, plus scoped writes, worker queue access, and shop lookup access.
  - Empty canonical scope denies private access, retired legacy settings have no effect, and a malformed canonical UUID raises `22P02`.
  - A single backend is reused across commit, rollback, savepoint rollback and release, and statement timeout.
  - Fresh installs and populated upgrades preserve checksums, recover cleanly from failure, and pass empty reruns.
  - Exact helper grants, `FORCE ROW LEVEL SECURITY` policies, zero legacy references in routines, policies, and views, and zero drift against `packages/db/migrations/schema.sql`.
- **Live upgrade and concurrency gates.** `packages/db/test/wave3b-expand-contract.test.ts`, `packages/db/test/wave3b-cutover.test.ts`, and `packages/db/test/wave3b-contract.test.ts` keep historical upgrade paths, lock contention rollbacks, and first-insert arbitration verified on live PostgreSQL 18.
